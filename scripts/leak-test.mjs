// Kill-switch leak monitor for a real machine.
//
// 1. With Anti VPN DISCONNECTED, learn your real address:
//      node scripts/leak-test.mjs learn
// 2. Connect with the Kill Switch ON, then watch for leaks while the connection breaks:
//      node scripts/leak-test.mjs watch [--seconds 300]
//    Break the connection however you like (turn Wi-Fi off/on, unplug, switch networks…), or on
//    Windows let the script do it from an elevated terminal:
//      node scripts/leak-test.mjs watch --drop <VPN server IP> --drop-every 45 --drop-for 25
//    which blocks the VPN server in Windows Firewall periodically, forcing reconnects.
//
// Several times a second it asks Cloudflare which address it sees, over IPv4 and IPv6, by IP
// literal (raw routing, no DNS) and by name (DNS path). Every answer is classified as
// blocked (good while the VPN is down), VPN address (good), or REAL address (= leak).
// Exit code 1 if any leak was seen. Only Cloudflare's public /cdn-cgi/trace endpoint is contacted.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE = join(tmpdir(), "antivpn-leaktest.json");
const PROBES = [
  { name: "IPv4 raw", url: "https://1.1.1.1/cdn-cgi/trace" },
  { name: "IPv6 raw", url: "https://[2606:4700:4700::1111]/cdn-cgi/trace" },
  { name: "DNS", url: "https://cloudflare.com/cdn-cgi/trace" },
];

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i > 0 ? args[i + 1] : def;
};

async function probe(url, timeout = 2500) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeout), cache: "no-store" });
    const text = await r.text();
    return text.match(/^ip=(.+)$/m)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function fwRule(add, ip) {
  const name = "AntiVPN-LeakTest";
  try {
    if (add) execFileSync("netsh", ["advfirewall", "firewall", "add", "rule", `name=${name}`, "dir=out", "action=block", `remoteip=${ip}`], { stdio: "ignore" });
    else execFileSync("netsh", ["advfirewall", "firewall", "delete", "rule", `name=${name}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function learn() {
  const real = new Set();
  for (const p of PROBES) {
    const ip = await probe(p.url, 6000);
    console.log(`${p.name.padEnd(9)} ${ip ?? "no answer"}`);
    if (ip) real.add(ip);
  }
  if (!real.size) {
    console.error("No answer at all. Run this while Anti VPN is disconnected and the internet works.");
    process.exit(2);
  }
  writeFileSync(STATE, JSON.stringify({ real: [...real], at: Date.now() }));
  console.log(`\nSaved your real address(es) to ${STATE}. Now connect with the Kill Switch on and run: node scripts/leak-test.mjs watch`);
}

async function watch() {
  let real;
  try {
    real = new Set(JSON.parse(readFileSync(STATE, "utf8")).real);
  } catch {
    console.error("Run `node scripts/leak-test.mjs learn` first, while disconnected.");
    process.exit(2);
  }
  const seconds = Number(opt("seconds", 300));
  const drop = opt("drop");
  const dropEvery = Number(opt("drop-every", 45)) * 1000;
  const dropFor = Number(opt("drop-for", 25)) * 1000;
  if (drop && process.platform !== "win32") {
    console.error("--drop is only implemented for Windows. Toggle Wi-Fi by hand instead.");
    process.exit(2);
  }
  const counts = { blocked: 0, vpn: 0, leak: 0 };
  const leaks = [];
  const t0 = Date.now();
  let dropping = false;
  let nextDrop = drop ? t0 + 10_000 : Infinity;
  let undropAt = Infinity;
  const cleanup = () => drop && fwRule(false);
  process.on("SIGINT", () => {
    cleanup();
    report();
  });

  function report() {
    console.log(`\n${counts.vpn} via VPN, ${counts.blocked} blocked, ${counts.leak} LEAKED`);
    for (const l of leaks.slice(0, 20)) console.log(`  LEAK ${l}`);
    process.exit(counts.leak ? 1 : 0);
  }

  console.log(`Watching for ${seconds}s. Real address(es): ${[...real].join(", ")}. Ctrl+C to stop.\n`);
  while (Date.now() - t0 < seconds * 1000) {
    const now = Date.now();
    if (drop && !dropping && now >= nextDrop) {
      dropping = fwRule(true, drop);
      undropAt = now + dropFor;
      console.log(`[${((now - t0) / 1000).toFixed(1)}s] blocking VPN server ${drop} ${dropping ? "" : "(FAILED – run elevated)"}`);
    } else if (dropping && now >= undropAt) {
      fwRule(false);
      dropping = false;
      nextDrop = now + dropEvery;
      console.log(`[${((now - t0) / 1000).toFixed(1)}s] VPN server reachable again`);
    }
    const results = await Promise.all(PROBES.map(async (p) => [p.name, await probe(p.url)]));
    const line = results.map(([name, ip]) => {
      if (!ip) {
        counts.blocked++;
        return `${name}: blocked`;
      }
      if (real.has(ip)) {
        counts.leak++;
        leaks.push(`${new Date().toISOString()} ${name} saw ${ip}`);
        return `${name}: REAL ${ip}  <<< LEAK`;
      }
      counts.vpn++;
      return `${name}: ${ip}`;
    });
    console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${line.join(" | ")}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  cleanup();
  report();
}

if (cmd === "learn") await learn();
else if (cmd === "watch") await watch();
else console.log("Usage: node scripts/leak-test.mjs learn | watch [--seconds N] [--drop <server IP> --drop-every S --drop-for S]");
