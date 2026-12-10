// Kill-switch behaviour of the VPN state machine against a simulated engine/network.
// The core invariant: while the kill switch is on and the user has not disconnected,
// there is never a moment where no sing-box core captures traffic.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Settings } from "../shared/types";
import { VpnManager } from "../electron/vpn";
import {
  exposures,
  FAST_TIMING,
  FakeDriver,
  firstUp,
  makeProfile,
  makeSettings,
  makeStore,
  sleep,
  waitUntil,
} from "./fake-engine";

const managers: VpnManager[] = [];

function setup(settings: Partial<Settings> = {}, profiles = [makeProfile("a"), makeProfile("b"), makeProfile("wg", "endpoint")]) {
  const driver = new FakeDriver();
  const store = makeStore(makeSettings(settings), profiles);
  const vpn = new VpnManager(store as never, () => true, driver, { timing: FAST_TIMING, fetchPublicIp: async () => null });
  vpn.on("log", () => {});
  managers.push(vpn);
  return { driver, store, vpn, net: driver.net };
}

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
});

function assertNoLeak(driver: FakeDriver, until?: number) {
  const start = firstUp(driver.timeline);
  assert.ok(start >= 0, "no core ever came up");
  const leaks = exposures(driver.timeline, start, until);
  assert.deepEqual(leaks, [], `traffic was uncaptured (real IP exposed):\n  ${leaks.join("\n  ")}`);
}

/** Two cores alive at the same time must never share a TUN slot. */
function assertSlotsDistinct(driver: FakeDriver) {
  for (const e of driver.timeline) {
    assert.equal(new Set(e.slots).size, e.slots.length, `two cores on one TUN slot at t=${e.t}`);
  }
}

describe("kill switch ON", () => {
  it("unstable network: never releases traffic while reconnecting", async () => {
    const { driver, vpn, net } = setup();
    await vpn.connect("a");
    assert.equal(vpn.state.status, "connected");

    // The network drops long enough for health checks to fail and several retries to run.
    net.online = false;
    await waitUntil(() => vpn.state.status === "reconnecting", 2000, "reconnecting");
    assert.equal(vpn.state.blocking, true);
    await waitUntil(() => (vpn.state.reconnect?.attempt ?? 0) >= 4, 3000, "4 reconnect attempts");

    // Flapping: back for a moment, gone again, then stable.
    net.online = true;
    await sleep(5);
    net.online = false;
    await sleep(80);
    net.online = true;
    await waitUntil(() => vpn.state.status === "connected", 3000, "connected again");

    assertNoLeak(driver);
    assertSlotsDistinct(driver);
  });

  it("does not restart a healthy-but-unreachable tunnel on every retry", async () => {
    const { driver, vpn, net } = setup();
    await vpn.connect("a");
    const startsBefore = driver.starts;
    net.online = false;
    await waitUntil(() => (vpn.state.reconnect?.attempt ?? 0) >= 4, 3000, "4 reconnect attempts");
    // The tunnel itself fails closed; a fresh core is only tried now and then.
    assert.ok(driver.starts - startsBefore <= 2, `restarted the core ${driver.starts - startsBefore} times during the outage`);
    assertNoLeak(driver);
  });

  it("tunnel cannot start while reconnecting: the blocker holds traffic, and hands over without a gap", async () => {
    const { driver, vpn, net } = setup();
    await vpn.connect("a");
    net.online = false;
    net.failStart.add("tunnel");
    // Force a fresh core: the running tunnel crashes.
    driver.current!.crash();
    await waitUntil(() => driver.current?.mode === "blocker", 2000, "blocker up");
    await waitUntil(() => (vpn.state.reconnect?.attempt ?? 0) >= 3, 3000, "3 attempts");
    assert.equal(vpn.state.blocking, true);

    net.failStart.delete("tunnel");
    net.online = true;
    await waitUntil(() => vpn.state.status === "connected", 3000, "connected");
    assert.equal(driver.current?.mode, "tunnel");
    assert.equal(driver.live.length, 1, "blocker must be stopped once the tunnel owns traffic");
    assertNoLeak(driver);
    assertSlotsDistinct(driver);
  });

  it("core crash: a replacement is started immediately and there is no second gap", async () => {
    const { driver, vpn, net } = setup();
    await vpn.connect("a");
    net.online = false;
    driver.current!.crash();
    await waitUntil(() => driver.live.length > 0, 2000, "replacement core");
    await sleep(150);
    net.online = true;
    await waitUntil(() => vpn.state.status === "connected", 3000, "connected");
    assertNoLeak(driver);
  });

  it("switching to another config while connected keeps traffic captured", async () => {
    const { driver, vpn } = setup();
    await vpn.connect("a");
    await vpn.connect("b");
    assert.equal(vpn.state.status, "connected");
    assert.equal(vpn.state.profileId, "b");
    assert.equal(driver.live.length, 1);
    assertNoLeak(driver);
    assertSlotsDistinct(driver);
  });

  it("switching to a dead config keeps traffic blocked instead of releasing it", async () => {
    const { driver, vpn, net } = setup();
    await vpn.connect("a");
    net.deadProfiles.add("b");
    await vpn.connect("b");
    assert.equal(vpn.state.status, "reconnecting");
    assert.equal(vpn.state.blocking, true);
    assert.ok(driver.live.length >= 1);
    assertNoLeak(driver);
  });

  it("changing settings (exceptions) while connected restarts without a gap", async () => {
    const { driver, vpn, store } = setup();
    await vpn.connect("a");
    store.settings.data = { ...store.settings.data, killSwitch: { enabled: true, exceptions: ["ir"] } };
    await vpn.applySettings();
    await waitUntil(() => vpn.state.status === "connected" && driver.starts >= 2, 2000, "restarted");
    assert.equal(driver.live.length, 1);
    assertNoLeak(driver);
    assertSlotsDistinct(driver);
  });

  it("changing settings while reconnecting does not open a gap", async () => {
    const { driver, vpn, store, net } = setup();
    await vpn.connect("a");
    net.online = false;
    await waitUntil(() => vpn.state.status === "reconnecting", 2000, "reconnecting");
    store.settings.data = { ...store.settings.data, mtu: 1400 };
    await vpn.applySettings();
    await sleep(100);
    net.online = true;
    await waitUntil(() => vpn.state.status === "connected", 3000, "connected");
    assertNoLeak(driver);
    assertSlotsDistinct(driver);
  });

  it("'Reconnect now' during an outage keeps traffic captured", async () => {
    const { driver, vpn, net } = setup();
    await vpn.connect("a");
    net.online = false;
    await waitUntil(() => vpn.state.status === "reconnecting", 2000, "reconnecting");
    await vpn.reconnectNow();
    await vpn.reconnectNow();
    net.online = true;
    await vpn.reconnectNow();
    await waitUntil(() => vpn.state.status === "connected", 3000, "connected");
    assertNoLeak(driver);
    assertSlotsDistinct(driver);
  });

  it("first connect fails: traffic is blocked, not released", async () => {
    const { driver, vpn, net } = setup();
    net.online = false;
    await vpn.connect("a");
    assert.equal(vpn.state.status, "reconnecting");
    assert.equal(vpn.state.blocking, true);
    assert.ok(driver.live.length >= 1);
    net.online = true;
    await waitUntil(() => vpn.state.status === "connected", 3000, "connected");
    assertNoLeak(driver);
  });

  it("WireGuard (endpoint) config: long outage still never releases traffic", async () => {
    const { driver, vpn, net } = setup();
    await vpn.connect("wg");
    net.online = false;
    await waitUntil(() => (vpn.state.reconnect?.attempt ?? 0) >= 5, 4000, "5 attempts");
    net.online = true;
    await waitUntil(() => vpn.state.status === "connected", 3000, "connected");
    assertNoLeak(driver);
    assertSlotsDistinct(driver);
  });

  it("disconnect while a reconnect is starting leaves nothing running", async () => {
    const { driver, vpn, net } = setup();
    await vpn.connect("a");
    net.online = false;
    driver.current!.crash();
    await sleep(5); // replacement is starting
    await vpn.disconnect();
    await sleep(120);
    assert.equal(vpn.state.status, "disconnected");
    assert.equal(driver.live.length, 0, "an orphan core kept running after disconnect");
  });

  it("turning the kill switch off while blocking releases traffic", async () => {
    const { driver, vpn, net, store } = setup();
    net.online = false;
    net.failStart.add("tunnel");
    await vpn.connect("a");
    await waitUntil(() => driver.current?.mode === "blocker", 2000, "blocker");
    store.settings.data = { ...store.settings.data, killSwitch: { enabled: false, exceptions: [] } };
    await vpn.applySettings();
    assert.equal(vpn.state.status, "disconnected");
    assert.equal(driver.live.length, 0);
  });
});

describe("kill switch OFF", () => {
  it("releases traffic while reconnecting and gives up after the limit", async () => {
    const { driver, vpn, net } = setup({ killSwitch: { enabled: false, exceptions: [] } });
    await vpn.connect("a");
    net.online = false;
    await waitUntil(() => vpn.state.status === "reconnecting", 2000, "reconnecting");
    assert.equal(vpn.state.blocking, false);
    await waitUntil(() => vpn.state.status === "disconnected", 5000, "gave up");
    assert.match(vpn.state.error ?? "", /Could not reconnect/);
    assert.equal(driver.live.length, 0);
  });

  it("first connect failure reports an error and leaves nothing running", async () => {
    const { driver, vpn, net } = setup({ killSwitch: { enabled: false, exceptions: [] } });
    net.online = false;
    await vpn.connect("a");
    assert.equal(vpn.state.status, "disconnected");
    assert.ok(vpn.state.error);
    assert.equal(driver.live.length, 0);
  });
});

describe("handover", () => {
  it("a replaced core is killed without route cleanup; disconnect stops gracefully", async () => {
    const { driver, vpn } = setup();
    await vpn.connect("a");
    await vpn.connect("b");
    const [first, second] = driver.all;
    assert.equal(first.stoppedWithHandover, true, "replaced core must be stopped as a handover");
    await vpn.disconnect();
    assert.equal(second.stoppedWithHandover, false, "disconnect must let sing-box clean up its routes");
  });
});

describe("disconnect", () => {
  it("stops every core", async () => {
    const { driver, vpn } = setup();
    await vpn.connect("a");
    await vpn.disconnect();
    assert.equal(driver.live.length, 0);
    assert.equal(vpn.state.status, "disconnected");
    assert.equal(vpn.state.blocking, false);
  });
});
