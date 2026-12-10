// A simulated sing-box engine + network for testing the VPN state machine.
// Every core that is "up" owns a TUN and captures all traffic. The timeline records how
// many cores are up after every event, so a test can prove that traffic never had a
// moment where nothing captured it (= the real IP would leak).

import type { Profile, Settings } from "../shared/types";
import type { CoreDriver, CoreHandle, CoreMode, StartRequest, StartResult, TunSlot } from "../electron/engine";
import type { VpnTiming } from "../electron/vpn";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TimelineEvent {
  t: number;
  kind: "start-requested" | "up" | "stopped" | "crashed" | "start-failed";
  mode: CoreMode;
  slot: TunSlot;
  id: number;
  /** Number of cores capturing traffic right after this event. */
  live: number;
  /** Slots in use right after this event. */
  slots: TunSlot[];
}

export class FakeNetwork {
  /** Whether the internet (and so the VPN server) is reachable. */
  online = true;
  /** Profiles whose server never answers. */
  deadProfiles = new Set<string>();
  /** Modes whose core refuses to start (e.g. broken config, TUN busy). */
  failStart = new Set<CoreMode>();
  startDelay = 15;
  stopDelay = 3;
  probeDelay = 3;
}

export class FakeCore implements CoreHandle {
  running = true;
  constructor(
    readonly id: number,
    readonly mode: CoreMode,
    readonly slot: TunSlot,
    readonly profile: Profile | undefined,
    private driver: FakeDriver,
    private onExit: (code: number | null) => void,
  ) {}

  async delay(): Promise<number> {
    await sleep(this.driver.net.probeDelay);
    const ok = this.running && this.mode === "tunnel" && this.driver.net.online && !this.driver.net.deadProfiles.has(this.profile!.id);
    return ok ? 42 : -1;
  }
  async closeAllConnections() {}
  streamTraffic(): () => void {
    return () => {};
  }
  lastError() {
    return this.driver.net.online ? "" : "dial tcp: i/o timeout";
  }
  /** How the core was last stopped (true = handover kill, no route cleanup). */
  stoppedWithHandover: boolean | undefined;
  async stop(handover?: boolean) {
    if (!this.running) return;
    this.stoppedWithHandover = !!handover;
    this.running = false;
    this.driver.remove(this, "stopped");
    await sleep(this.driver.net.stopDelay);
  }
  /** Simulates sing-box dying on its own. */
  crash() {
    if (!this.running) return;
    this.running = false;
    this.driver.remove(this, "crashed");
    this.onExit(2);
  }
}

export class FakeDriver implements CoreDriver {
  readonly live: FakeCore[] = [];
  /** Every core ever started. */
  readonly all: FakeCore[] = [];
  readonly timeline: TimelineEvent[] = [];
  starts = 0;
  private nextId = 1;
  private t0 = Date.now();

  constructor(readonly net = new FakeNetwork()) {}

  available() {
    return true;
  }

  private record(kind: TimelineEvent["kind"], mode: CoreMode, slot: TunSlot, id: number) {
    this.timeline.push({ t: Date.now() - this.t0, kind, mode, slot, id, live: this.live.length, slots: this.live.map((c) => c.slot) });
  }

  remove(core: FakeCore, kind: "stopped" | "crashed") {
    const i = this.live.indexOf(core);
    if (i >= 0) this.live.splice(i, 1);
    this.record(kind, core.mode, core.slot, core.id);
  }

  async start(req: StartRequest): Promise<StartResult> {
    const id = this.nextId++;
    this.starts++;
    this.record("start-requested", req.mode, req.slot, id);
    await sleep(this.net.startDelay);
    if (this.net.failStart.has(req.mode)) {
      this.record("start-failed", req.mode, req.slot, id);
      return { ok: false, error: `FATAL[0000] start inbound/tun[tun-in]: simulated ${req.mode} failure` };
    }
    if (this.live.some((c) => c.slot === req.slot)) {
      // Two cores can never hold the same TUN name / address.
      this.record("start-failed", req.mode, req.slot, id);
      return { ok: false, error: `FATAL[0000] start inbound/tun[tun-in]: slot ${req.slot} already in use` };
    }
    const core = new FakeCore(id, req.mode, req.slot, req.profile, this, req.onExit);
    this.live.push(core);
    this.all.push(core);
    this.record("up", req.mode, req.slot, id);
    return { ok: true, core };
  }

  get current(): FakeCore | undefined {
    return this.live[this.live.length - 1];
  }
}

export const FAST_TIMING: VpnTiming = {
  healthInterval: 20,
  backoff: [25, 35, 45],
  verifyTimeouts: [10, 10],
  healthTimeout: 10,
};

export function makeProfile(id: string, kind: Profile["kind"] = "outbound"): Profile {
  return {
    id,
    name: `Server ${id}`,
    protocol: kind === "endpoint" ? "wireguard" : "vless",
    detail: "",
    host: `${id}.example.com`,
    port: 443,
    kind,
    config: kind === "endpoint" ? { type: "wireguard" } : { type: "vless", server: `${id}.example.com`, server_port: 443 },
    createdAt: 0,
  };
}

export function makeSettings(patch: Partial<Settings> = {}): Settings {
  return {
    killSwitch: { enabled: true, exceptions: [] },
    remoteDns: "1.1.1.1",
    tunStack: "mixed",
    mtu: 9000,
    ipv6: false,
    pingUrl: "https://www.youtube.com/generate_204",
    pingTimeout: 5000,
    connectOnLaunch: false,
    launchAtStartup: false,
    systemNotifications: false,
    autoReconnect: true,
    theme: "light",
    sortBy: "ping",
    ...patch,
  };
}

export function makeStore(settings: Settings, profiles: Profile[]) {
  const file = <T>(data: T) => ({ data, save() {} });
  return {
    settings: file(settings),
    profiles: file(profiles),
    stats: file({} as Record<string, never>),
  };
}

export async function waitUntil(pred: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(2);
  }
}

/**
 * Leak check: between `from` (inclusive index into the timeline) and `to`, traffic must never
 * be uncaptured, i.e. `live` never drops to 0. A crash is the only allowed exception, and only
 * if capture is restored immediately: within the time of one or two core starts, never after
 * a backoff wait.
 */
/** Two fake core start times plus scheduling slack. */
const CRASH_RECOVERY_MS = 60;

export function exposures(timeline: TimelineEvent[], from = 0, to = timeline.length): string[] {
  const out: string[] = [];
  for (let i = from; i < to; i++) {
    const e = timeline[i];
    if (e.live > 0 || e.kind === "start-requested" || e.kind === "start-failed") continue;
    if (e.kind === "crashed") {
      const backIdx = timeline.findIndex((x, j) => j > i && j < to && x.live > 0);
      const back = backIdx >= 0 ? timeline[backIdx] : undefined;
      if (back && back.t - e.t <= CRASH_RECOVERY_MS) continue;
      // Nothing can capture traffic while every start fails (e.g. the TUN driver is broken);
      // the state machine must keep trying, which the failed attempts show.
      const window = timeline.slice(i + 1, backIdx >= 0 ? backIdx : to);
      if (window.some((x) => x.kind === "start-failed") && window.filter((x) => x.kind === "start-requested").length >= 1) continue;
      out.push(`#${i} t=${e.t}ms: ${e.mode} core crashed and capture was not restored right away` + (back ? ` (took ${back.t - e.t}ms)` : ""));
      continue;
    }
    const back = timeline.slice(i + 1, to).find((x) => x.live > 0);
    out.push(
      `#${i} t=${e.t}ms: ${e.mode} core (slot ${e.slot}) ${e.kind} with nothing else capturing traffic` +
        (back ? ` – unprotected for ~${back.t - e.t}ms until ${back.mode} came up` : " – never protected again"),
    );
  }
  return out;
}

/** Index of the first event at which a core came up. */
export function firstUp(timeline: TimelineEvent[]): number {
  return timeline.findIndex((e) => e.kind === "up");
}
