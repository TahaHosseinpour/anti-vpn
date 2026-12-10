// Leak-relevant properties of the generated sing-box configs, plus validation by the real
// sing-box binary (`sing-box check`) when it is installed in resources/bin.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Profile } from "../shared/types";
import { buildBlockerConfig, buildTunnelConfig, PINGER_EXE, PROXY_TAG, tunSlot } from "../electron/singbox-config";
import { makeSettings } from "./fake-engine";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests poke into loosely typed sing-box JSON
type Json = Record<string, any>;
const opts = { clashPort: 9090, clashSecret: "x" };

const vless: Profile = {
  id: "p1",
  name: "vless",
  protocol: "vless",
  detail: "",
  host: "example.com",
  port: 443,
  kind: "outbound",
  createdAt: 0,
  config: { type: "vless", server: "example.com", server_port: 443, uuid: "bf000d23-0752-40b4-affe-68f7707a9661", detour: "direct" },
};
const wireguard: Profile = {
  id: "p2",
  name: "wg",
  protocol: "wireguard",
  detail: "",
  host: "1.2.3.4",
  port: 51820,
  kind: "endpoint",
  createdAt: 0,
  config: {
    type: "wireguard",
    address: ["10.0.0.2/32"],
    private_key: "YNXtAzepDqRv9H52osJVDQnznT5AM11eCK3ESpwSt04=",
    mtu: 1280,
    peers: [
      {
        address: "1.2.3.4",
        port: 51820,
        public_key: "Z1XXLsKYkYxuiYjJIkRvtIKFepCYHTgON+GwPq7SOV4=",
        allowed_ips: ["0.0.0.0/0", "::/0"],
      },
    ],
  },
};

const tun = (c: Json) => c.inbounds.find((i: Json) => i.type === "tun");
const rules = (c: Json): Json[] => c.route.rules;

describe("TUN capture", () => {
  for (const ipv6 of [false, true]) {
    it(`captures IPv6 even when the IPv6 setting is ${ipv6 ? "on" : "off"} (tunnel + blocker)`, () => {
      const s = makeSettings({ ipv6 });
      for (const c of [buildTunnelConfig(vless, s, opts), buildBlockerConfig(s, opts)] as Json[]) {
        const t = tun(c);
        assert.ok(t.address.some((a: string) => a.includes(":")), "no IPv6 address: ::/0 would not be routed into the TUN");
        assert.equal(t.auto_route, true);
        assert.equal(t.strict_route, true);
      }
    });
  }

  it("rejects IPv6 in the tunnel when IPv6 is off, and only then", () => {
    const off = rules(buildTunnelConfig(vless, makeSettings({ ipv6: false }), opts) as Json);
    assert.ok(off.some((r) => r.ip_version === 6 && r.action === "reject"));
    const on = rules(buildTunnelConfig(vless, makeSettings({ ipv6: true }), opts) as Json);
    assert.ok(!on.some((r) => r.ip_version === 6));
  });

  it("the two slots never share an interface name or address", () => {
    for (const platform of ["win32", "darwin"] as const) {
      const a = tunSlot(0, platform);
      const b = tunSlot(1, platform);
      assert.notEqual(a.inet4, b.inet4);
      assert.notEqual(a.inet6, b.inet6);
      if (platform === "win32") assert.notEqual(a.name, b.name);
      else assert.equal(a.name, undefined); // macOS picks utunN itself
    }
    const c0 = tun(buildTunnelConfig(vless, makeSettings(), { ...opts, slot: 0 }) as Json);
    const c1 = tun(buildBlockerConfig(makeSettings(), { ...opts, slot: 1 }) as Json);
    assert.notDeepEqual(c0.address, c1.address);
  });
});

describe("tunnel routing", () => {
  it("sends everything that is not LAN / an exception / the pinger to the proxy", () => {
    const s = makeSettings({ killSwitch: { enabled: true, exceptions: ["ir", "8.8.8.8"] } });
    const c = buildTunnelConfig(vless, s, opts) as Json;
    assert.equal(c.route.final, PROXY_TAG);
    for (const r of rules(c)) {
      if (r.outbound !== "direct") continue;
      const allowed =
        r.ip_is_private === true ||
        (Array.isArray(r.process_name) && r.process_name.length === 1 && r.process_name[0] === PINGER_EXE) ||
        JSON.stringify(r.domain_suffix) === JSON.stringify(["ir"]) ||
        JSON.stringify(r.ip_cidr) === JSON.stringify(["8.8.8.8/32"]);
      assert.ok(allowed, `unexpected direct rule: ${JSON.stringify(r)}`);
    }
  });

  it("hijacks DNS before any direct rule, and resolves through the tunnel by default", () => {
    const c = buildTunnelConfig(vless, makeSettings(), opts) as Json;
    const r = rules(c);
    const dns = r.findIndex((x) => x.action === "hijack-dns");
    const firstDirect = r.findIndex((x) => x.outbound === "direct");
    assert.ok(dns >= 0 && dns < firstDirect);
    assert.equal(c.dns.final, "remote");
    assert.equal(c.dns.servers.find((x: Json) => x.tag === "remote").detour, PROXY_TAG);
  });

  it("strips a detour from the profile (it could point at 'direct')", () => {
    const c = buildTunnelConfig(vless, makeSettings(), opts) as Json;
    const node = c.outbounds.find((o: Json) => o.tag === PROXY_TAG);
    assert.equal(node.detour, undefined);
    assert.equal(vless.config.detour, "direct", "the stored profile must not be mutated");
  });
});

describe("blocker", () => {
  it("rejects everything except LAN, exceptions and the pinger", () => {
    const c = buildBlockerConfig(makeSettings({ killSwitch: { enabled: true, exceptions: ["ir"] } }), opts) as Json;
    const r = rules(c);
    assert.deepEqual(r[r.length - 1], { action: "reject" });
    assert.ok(c.dns.rules.some((x: Json) => x.invert === true && x.rcode === "REFUSED"));
  });

  it("refuses all DNS when there are no exceptions", () => {
    const c = buildBlockerConfig(makeSettings(), opts) as Json;
    assert.deepEqual(c.dns.rules, [{ domain_regex: [".*"], action: "predefined", rcode: "REFUSED" }]);
  });
});

const exe = join(process.cwd(), "resources", "bin", process.platform === "win32" ? "sing-box.exe" : "sing-box");

describe("sing-box check", { skip: !existsSync(exe) && "sing-box not installed (npm run fetch-core)" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "antivpn-test-"));
  const check = (name: string, config: unknown) => {
    const file = join(dir, `${name}.json`);
    writeFileSync(file, JSON.stringify(config));
    try {
      execFileSync(exe, ["check", "-c", file], { stdio: "pipe", windowsHide: true });
    } catch (e) {
      const err = e as { stderr?: Buffer; stdout?: Buffer };
      assert.fail(`${name}: ${err.stderr?.toString() || err.stdout?.toString() || e}`);
    }
  };
  const variants = [
    ["ipv6-off", makeSettings({ ipv6: false })],
    ["ipv6-on", makeSettings({ ipv6: true })],
    ["exceptions", makeSettings({ killSwitch: { enabled: true, exceptions: ["ir", "10.0.0.0/8", "2001:db8::/32"] } })],
  ] as const;
  for (const [name, s] of variants) {
    for (const slot of [0, 1] as const) {
      it(`tunnel (vless) ${name} slot ${slot}`, () => check(`t-vless-${name}-${slot}`, buildTunnelConfig(vless, s, { ...opts, slot })));
      it(`tunnel (wireguard) ${name} slot ${slot}`, () => check(`t-wg-${name}-${slot}`, buildTunnelConfig(wireguard, s, { ...opts, slot })));
      it(`blocker ${name} slot ${slot}`, () => check(`b-${name}-${slot}`, buildBlockerConfig(s, { ...opts, slot })));
    }
  }
  it("cleanup", () => rmSync(dir, { recursive: true, force: true }));
});
