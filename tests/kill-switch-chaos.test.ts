// Randomized stress test: interleaves network flaps, core crashes, failed starts,
// config switches, settings changes and "Reconnect now" while the kill switch is on.
// After any sequence: traffic was never uncaptured (except the instant of a crash, with an
// immediate replacement), two cores never shared a TUN slot, and disconnect leaves nothing running.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VpnManager } from "../electron/vpn";
import { exposures, FAST_TIMING, FakeDriver, firstUp, makeProfile, makeSettings, makeStore, sleep, waitUntil } from "./fake-engine";

/** Small deterministic PRNG so a failing seed can be replayed. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

async function chaos(seed: number) {
  const rand = rng(seed);
  const driver = new FakeDriver();
  const net = driver.net;
  const profiles = [makeProfile("a"), makeProfile("b"), makeProfile("wg", "endpoint")];
  const store = makeStore(makeSettings(), profiles);
  const vpn = new VpnManager(store as never, () => true, driver, { timing: FAST_TIMING, fetchPublicIp: async () => null });
  vpn.on("log", () => {});
  const steps: string[] = [];
  const pending: Promise<unknown>[] = [];

  await vpn.connect("a");
  for (let i = 0; i < 60; i++) {
    const r = rand();
    if (r < 0.3) {
      net.online = !net.online;
      steps.push(`online=${net.online}`);
    } else if (r < 0.4) {
      steps.push("crash");
      driver.current?.crash();
    } else if (r < 0.5) {
      const m = rand() < 0.5 ? "tunnel" : "blocker";
      if (net.failStart.has(m)) net.failStart.delete(m);
      else net.failStart.add(m);
      steps.push(`failStart=${[...net.failStart].join("+") || "none"}`);
    } else if (r < 0.62) {
      const p = profiles[Math.floor(rand() * profiles.length)].id;
      steps.push(`connect(${p})`);
      pending.push(vpn.connect(p));
    } else if (r < 0.72) {
      steps.push("settings");
      store.settings.data = { ...store.settings.data, mtu: 1300 + Math.floor(rand() * 200) };
      pending.push(vpn.applySettings());
    } else if (r < 0.82) {
      steps.push("reconnectNow");
      pending.push(vpn.reconnectNow());
    } else if (r < 0.87) {
      const dead = rand() < 0.5;
      if (dead) net.deadProfiles.add("a");
      else net.deadProfiles.delete("a");
      steps.push(`a dead=${dead}`);
    }
    await sleep(Math.floor(rand() * 25));
  }
  // Let things settle on a healthy network, then disconnect.
  net.online = true;
  net.failStart.clear();
  net.deadProfiles.clear();
  await Promise.allSettled(pending);
  const ctx = `seed ${seed}; steps: ${steps.join(", ")}`;
  try {
    await waitUntil(() => vpn.state.status === "connected" && driver.live.length > 0, 4000, "connected after chaos");
  } catch (e) {
    throw new Error(`${(e as Error).message} (status ${vpn.state.status}); ${ctx}`);
  }
  const endOfProtection = driver.timeline.length;
  await vpn.disconnect();
  await sleep(60);

  const start = firstUp(driver.timeline);
  const leaks = exposures(driver.timeline, start, endOfProtection);
  assert.deepEqual(leaks, [], `traffic uncaptured; ${ctx}\n  ${leaks.join("\n  ")}`);
  for (const e of driver.timeline) {
    assert.equal(new Set(e.slots).size, e.slots.length, `two cores on one TUN slot at t=${e.t}; ${ctx}`);
  }
  assert.equal(driver.live.length, 0, `cores left running after disconnect; ${ctx}`);
}

describe("kill switch chaos", () => {
  for (let seed = 1; seed <= 25; seed++) {
    it(`random sequence #${seed}`, () => chaos(seed));
  }
});
