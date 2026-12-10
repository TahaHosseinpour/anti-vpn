// Connection state machine, health monitoring, kill switch and traffic accounting.

import { EventEmitter } from "node:events";
import type {
  Profile,
  PublicIpInfo,
  SpeedTestResult,
  TrafficSample,
  TrafficSnapshot,
  VpnState,
} from "../shared/types";
import { todayKey } from "./dates";
import type { CoreDriver, CoreHandle, CoreMode, TunSlot } from "./engine";
import type { Store } from "./store";

export interface VpnTiming {
  healthInterval: number;
  /** Delay before each reconnect attempt (the last value repeats when the kill switch is on). */
  backoff: number[];
  /** Timeouts of the two delay probes that verify a fresh tunnel. */
  verifyTimeouts: [number, number];
  healthTimeout: number;
}

export const DEFAULT_TIMING: VpnTiming = {
  healthInterval: 10_000,
  backoff: [3_000, 5_000, 10_000, 15_000, 30_000],
  verifyTimeouts: [6_000, 8_000],
  healthTimeout: 6_000,
};

const HEALTH_FAILS_BEFORE_DOWN = 2;
const MAX_RECONNECTS = 5;
/** With the kill switch on, every Nth reconnect attempt replaces the core instead of only probing it. */
const RESTART_EVERY = 3;
const HISTORY = 120;

/** Turns raw core / network errors into a short sentence for the UI. */
export function friendlyError(raw: string): string {
  const r = raw.toLowerCase();
  if (/unable to authenticate|handshake failed|auth/.test(r)) return "The server rejected the login. Check the username, password or key.";
  if (/timeout|timed out|deadline/.test(r)) return "The server did not respond in time.";
  if (/refused/.test(r)) return "The server refused the connection.";
  if (/no such host|lookup|nxdomain/.test(r)) return "The server address could not be found.";
  if (/reset by peer|eof|broken pipe/.test(r)) return "The connection was interrupted by the network.";
  if (/access is denied|permission|wintun|administrator|operation not permitted/.test(r)) return process.platform === "darwin"
      ? "macOS blocked the network adapter. Grant Anti VPN administrator permission."
      : "Windows blocked the network adapter. Run Anti VPN as administrator.";
  return "Could not establish the VPN connection.";
}

export interface VpnEvents {
  state: (s: VpnState) => void;
  traffic: (t: TrafficSnapshot) => void;
  log: (level: "info" | "warn" | "error", msg: string) => void;
  profileUpdated: (p: Profile) => void;
}

export class VpnManager extends EventEmitter {
  state: VpnState = { status: "disconnected", blocking: false };
  /** The core that currently captures traffic (tunnel or kill-switch blocker). */
  private core: CoreHandle | null = null;
  /** Profile the running tunnel core was built from (null for the blocker). */
  private coreProfileId: string | null = null;
  /** Slot of the most recently started core; the next core uses the other one. */
  private lastSlot: TunSlot = 1;
  /** Profile the user wants to be connected to (null = user wants VPN off). */
  private desired: string | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private healthFails = 0;
  private stopTraffic: (() => void) | null = null;
  private op = 0; // increments on every connect/disconnect so stale async work can bail out
  /** Number of start/verify sequences in flight (health checks pause meanwhile). */
  private busy = 0;
  /** Serializes every start/stop of a core, so two never race for the same TUN slot. */
  private coreLock: Promise<unknown> = Promise.resolve();
  private attempt = 0;

  history: TrafficSample[] = [];
  snapshot: TrafficSnapshot | null = null;

  constructor(
    private store: Pick<Store, "settings" | "profiles" | "stats">,
    private isAdmin: () => boolean,
    private driver: CoreDriver,
    opts: { timing?: VpnTiming; fetchPublicIp?: () => Promise<PublicIpInfo | null> } = {},
  ) {
    super();
    this.timing = opts.timing ?? DEFAULT_TIMING;
    this.lookupPublicIp = opts.fetchPublicIp ?? fetchPublicIp;
  }

  private timing: VpnTiming;
  private lookupPublicIp: () => Promise<PublicIpInfo | null>;

  private get mode(): CoreMode | null {
    return this.core?.mode ?? null;
  }

  private log(level: "info" | "warn" | "error", msg: string) {
    this.emit("log", level, msg);
  }

  private setState(patch: Partial<VpnState>) {
    this.state = { ...this.state, ...patch };
    this.emit("state", this.state);
  }

  private get settings() {
    return this.store.settings.data;
  }

  private profile(id: string | null): Profile | undefined {
    return id ? this.store.profiles.data.find((p) => p.id === id) : undefined;
  }

  // ---------------- public API ----------------

  async connect(profileId: string): Promise<void> {
    const p = this.profile(profileId);
    if (!p) throw new Error("Config not found");
    if (!this.driver.available()) throw new Error("CORE_MISSING");
    if (!this.isAdmin()) throw new Error("ADMIN_REQUIRED");

    const op = ++this.op;
    this.desired = profileId;
    this.attempt = 0;
    this.clearTimers();
    this.setState({
      status: "connecting",
      phase: "starting",
      profileId,
      error: undefined,
      errorDetail: undefined,
      reconnect: undefined,
      publicIp: undefined,
    });

    p.lastUsedAt = Date.now();
    this.store.settings.data.lastProfileId = p.id;
    this.store.settings.save();
    this.store.profiles.save();
    this.emit("profileUpdated", p);

    // A core that is already running (another config, or the blocker) keeps capturing
    // traffic until the new tunnel has replaced it.
    await this.bringUp(op, true);
  }

  async disconnect(): Promise<void> {
    const op = ++this.op;
    this.desired = null;
    this.attempt = 0;
    this.clearTimers();
    if (this.state.status !== "disconnected") this.setState({ status: "disconnecting", reconnect: undefined, phase: undefined });
    await this.exclusive(() => this.stopCoreLocked());
    if (op !== this.op) return;
    this.endSession();
    this.setState({
      status: "disconnected",
      blocking: false,
      since: undefined,
      publicIp: undefined,
      error: undefined,
      errorDetail: undefined,
      reconnect: undefined,
      phase: undefined,
    });
  }

  /** Skip the countdown and try to reconnect right away. */
  async reconnectNow(): Promise<void> {
    if (!this.desired || this.state.status !== "reconnecting") return;
    const op = ++this.op;
    this.clearTimers();
    await this.retry(op);
  }

  /** Called when settings that affect the running config change (exceptions, DNS...). */
  async applySettings(): Promise<void> {
    if (!this.desired) return;
    if (this.mode === "blocker" && !this.settings.killSwitch.enabled) {
      // Kill switch turned off while blocking -> release the internet.
      await this.disconnect();
      return;
    }
    const op = ++this.op;
    this.log("info", "Settings changed, restarting tunnel");
    this.clearTimers();
    // The new core is built with the new settings and replaces the running one without a gap.
    await this.bringUp(op, false);
  }

  async shutdown() {
    ++this.op;
    this.desired = null;
    this.clearTimers();
    await this.exclusive(() => this.stopCoreLocked());
    this.endSession();
  }

  // ---------------- core lifecycle ----------------

  private clearTimers() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.healthTimer = this.retryTimer = null;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.coreLock.then(fn, fn);
    this.coreLock = run.catch(() => undefined);
    return run;
  }

  /** Stops the current core. Only for when traffic should be released. Call inside `exclusive`. */
  private async stopCoreLocked() {
    this.stopTraffic?.();
    this.stopTraffic = null;
    const c = this.core;
    this.core = null;
    this.coreProfileId = null;
    if (c) await c.stop();
  }

  /**
   * Make-before-break: starts a new core on the other TUN slot while the current one keeps
   * capturing traffic, and stops the old core only once the new one owns the traffic.
   * If the new core fails to start, the old one stays in place.
   */
  private replaceCore(op: number, mode: CoreMode, profile?: Profile): Promise<{ ok: boolean; error?: string }> {
    return this.exclusive(async () => {
      if (op !== this.op) return { ok: false, error: "cancelled" };
      const old = this.core;
      const slot: TunSlot = old ? (old.slot === 0 ? 1 : 0) : this.lastSlot === 0 ? 1 : 0;
      let handle: CoreHandle | null = null;
      const res = await this.driver.start({
        mode,
        profile,
        settings: this.settings,
        slot,
        onLog: (l) => this.log(/FATAL|ERROR/.test(l) ? "error" : /WARN/.test(l) ? "warn" : "info", l),
        onExit: (code) => this.onCoreExit(handle, code),
      });
      if (!res.ok) return { ok: false, error: res.error };
      handle = res.core;
      if (!res.core.running) return { ok: false, error: res.core.lastError() || "sing-box exited while starting" };
      if (op !== this.op && (this.desired === null || this.core)) {
        // Superseded while starting (disconnect, another connect...) and something else
        // still captures traffic, or nothing needs to: never leave it running.
        await res.core.stop();
        return { ok: false, error: "cancelled" };
      }
      // Otherwise adopt it, even when superseded: if the old core died meanwhile, this one is
      // the only thing that can capture traffic, and the newer operation will replace it.
      this.core = res.core;
      this.coreProfileId = mode === "tunnel" && profile ? profile.id : null;
      this.lastSlot = slot;
      this.startTrafficStream(res.core);
      if (old && old !== res.core) await old.stop(true);
      return op === this.op ? { ok: true } : { ok: false, error: "cancelled" };
    });
  }

  /** True when the running core is a live tunnel for the profile the user wants. */
  private tunnelForDesired(): boolean {
    return !!this.core?.running && this.core.mode === "tunnel" && this.coreProfileId === this.desired;
  }

  /** Starts (or replaces) the tunnel for `desired` and verifies it. */
  private async bringUp(op: number, initial: boolean) {
    const p = this.profile(this.desired);
    if (!p) return;
    this.busy++;
    try {
      if (this.state.status !== "reconnecting") this.setState({ phase: "starting" });
      const res = await this.replaceCore(op, "tunnel", p);
      if (op !== this.op) return;
      if (!res.ok) {
        this.log("error", `Tunnel failed to start: ${res.error}`);
        await this.handleDown(op, friendlyError(res.error ?? ""), res.error ?? "", initial);
        return;
      }
      this.log("info", `Tunnel started with "${p.name}"`);
      if (this.state.status !== "reconnecting") this.setState({ phase: "connecting" });
      await this.verify(op, p, initial);
    } finally {
      this.busy--;
    }
  }

  /** Checks that the running tunnel reaches the internet; goes to handleDown if not. */
  private async verify(op: number, p: Profile, initial: boolean) {
    const core = this.core;
    if (!core) {
      await this.handleDown(op, "The VPN engine stopped unexpectedly.", "", initial);
      return;
    }
    const [t1, t2] = this.timing.verifyTimeouts;
    // The first request also completes the handshake.
    let ms = await core.delay(this.settings.pingUrl, t1);
    if (op !== this.op) return;
    if (ms < 0) {
      if (this.state.status !== "reconnecting") this.setState({ phase: "verifying" });
      ms = await core.delay(this.settings.pingUrl, t2);
    }
    if (op !== this.op) return;
    if (ms < 0) {
      const detail = core.lastError();
      await this.handleDown(op, detail ? friendlyError(detail) : "The server is not responding.", detail, initial);
      return;
    }
    this.onUp(p, ms, initial);
  }

  private onUp(p: Profile, ms: number, fresh: boolean) {
    const wasReconnecting = this.state.status === "reconnecting";
    this.healthFails = 0;
    this.attempt = 0;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    p.ping = ms;
    p.pingAt = Date.now();
    this.emit("profileUpdated", p);
    const since = fresh || !this.state.since ? Date.now() : this.state.since;
    if (fresh) this.resetSession();
    this.setState({
      status: "connected",
      blocking: false,
      error: undefined,
      errorDetail: undefined,
      reconnect: undefined,
      phase: undefined,
      since,
      profileId: p.id,
    });
    if (wasReconnecting) this.log("info", "VPN connection restored");
    this.startHealth();
    void this.refreshPublicIp(p);
  }

  /**
   * The VPN is supposed to be on but isn't working.
   * - First connect attempt with the kill switch off: give up and report the error.
   * - Kill switch off: release traffic and retry up to MAX_RECONNECTS times.
   * - Kill switch on: traffic must stay captured the whole time. A running tunnel for the
   *   wanted profile already fails closed (its proxy is unreachable), so it is kept; otherwise
   *   the blocker takes over. Retries never stop and never tear the capture down.
   */
  private async handleDown(op: number, reason: string, detail: string, initial: boolean) {
    if (op !== this.op || !this.desired) return;
    const ks = this.settings.killSwitch.enabled;

    if ((initial && !ks) || (!ks && !this.settings.autoReconnect) || (!ks && this.attempt >= MAX_RECONNECTS)) {
      await this.exclusive(() => this.stopCoreLocked());
      if (op !== this.op) return;
      this.endSession();
      this.desired = null;
      const gaveUp = !initial && this.attempt >= MAX_RECONNECTS;
      this.setState({
        status: "disconnected",
        blocking: false,
        error: gaveUp ? `Could not reconnect after ${MAX_RECONNECTS} attempts. ${reason}` : reason,
        errorDetail: detail || undefined,
        reconnect: undefined,
        phase: undefined,
        since: undefined,
        publicIp: undefined,
      });
      return;
    }

    if (ks) {
      const c = this.core;
      if (!c?.running || (c.mode === "tunnel" && this.coreProfileId !== this.desired)) {
        const b = await this.replaceCore(op, "blocker");
        if (op !== this.op) return;
        if (!b.ok) this.log("error", `Kill switch blocker failed: ${b.error}`);
      }
    } else {
      await this.exclusive(() => this.stopCoreLocked()); // release the internet while we wait
    }
    if (op !== this.op) return;

    this.attempt++;
    const backoff = this.timing.backoff;
    const delay = backoff[Math.min(this.attempt - 1, backoff.length - 1)];
    this.log("warn", `VPN down (${detail || reason}). Reconnect attempt ${this.attempt} in ${delay / 1000}s.`);
    this.setState({
      status: "reconnecting",
      blocking: ks,
      error: reason,
      errorDetail: detail || undefined,
      phase: undefined,
      publicIp: undefined,
      reconnect: { attempt: this.attempt, max: ks ? 0 : MAX_RECONNECTS, nextAt: Date.now() + delay },
    });
    if (this.tunnelForDesired()) this.startHealth(); // may detect recovery before the timer fires
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (op !== this.op) return;
      void this.retry(op);
    }, delay);
  }

  /**
   * One reconnect attempt. sing-box dials the server again for every new connection, so a
   * running tunnel recovers by itself once the network is back: usually a probe is enough.
   * Every RESTART_EVERY attempts (or when no usable tunnel is running) a fresh core replaces
   * the current one, again without a gap.
   */
  private async retry(op: number) {
    const p = this.profile(this.desired);
    if (op !== this.op || !p) return;
    this.setState({ phase: "connecting" });
    if (this.settings.killSwitch.enabled && this.tunnelForDesired() && this.attempt % RESTART_EVERY !== 0) {
      const core = this.core!;
      this.busy++;
      try {
        const ms = await core.delay(this.settings.pingUrl, this.timing.verifyTimeouts[1]);
        if (op !== this.op) return;
        if (ms >= 0) {
          this.onUp(p, ms, false);
          return;
        }
        await this.handleDown(op, this.state.error ?? "The connection was lost.", core.lastError(), false);
      } finally {
        this.busy--;
      }
      return;
    }
    this.log("info", `Reconnecting (attempt ${this.attempt})...`);
    await this.bringUp(op, false);
  }

  private startHealth() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    const op = this.op;
    this.healthTimer = setInterval(async () => {
      const core = this.core;
      if (op !== this.op || !core || !this.tunnelForDesired() || this.busy) return;
      const ms = await core.delay(this.settings.pingUrl, this.timing.healthTimeout);
      if (op !== this.op || core !== this.core) return;
      if (ms >= 0) {
        this.healthFails = 0;
        if (this.state.status === "reconnecting") {
          const p = this.profile(this.desired);
          if (p) this.onUp(p, ms, false);
        }
        return;
      }
      if (this.state.status !== "connected") return;
      if (++this.healthFails >= HEALTH_FAILS_BEFORE_DOWN) {
        if (this.healthTimer) clearInterval(this.healthTimer);
        this.healthTimer = null;
        await core.closeAllConnections();
        await this.handleDown(op, "The connection was lost.", core.lastError(), false);
      }
    }, this.timing.healthInterval);
  }

  private onCoreExit(proc: CoreHandle | null, code: number | null) {
    if (!proc || proc !== this.core) return; // stopped intentionally
    const detail = `sing-box exited (code ${code}): ${proc.lastError()}`;
    this.log("error", detail);
    this.core = null;
    this.coreProfileId = null;
    this.stopTraffic?.();
    this.stopTraffic = null;
    if (!this.desired) return;
    const op = ++this.op;
    this.clearTimers();
    // Never keep showing "connected" while the replacement starts.
    this.setState({ status: "reconnecting", blocking: this.settings.killSwitch.enabled, phase: undefined, publicIp: undefined });
    // With the kill switch on this starts the blocker right away.
    void this.handleDown(op, "The VPN engine stopped unexpectedly.", detail, false);
  }

  // ---------------- public IP ----------------

  private async refreshPublicIp(p: Profile) {
    const op = this.op;
    const info = await this.lookupPublicIp();
    if (!info || op !== this.op || this.state.status !== "connected") return;
    this.setState({ publicIp: info });
    if (info.countryCode && p.country !== info.countryCode) {
      p.country = info.countryCode;
      this.store.profiles.save();
      this.emit("profileUpdated", p);
    }
  }

  // ---------------- traffic ----------------

  private sessionUp = 0;
  private sessionDown = 0;
  private sessionSeconds = 0;
  private peakUp = 0;
  private peakDown = 0;

  private resetSession() {
    this.sessionUp = this.sessionDown = this.sessionSeconds = this.peakUp = this.peakDown = 0;
    this.history = [];
    this.snapshot = null;
  }

  private endSession() {
    this.stopTraffic?.();
    this.stopTraffic = null;
    this.store.stats.save();
  }

  private startTrafficStream(api: CoreHandle) {
    this.stopTraffic?.();
    const stop = api.streamTraffic(
      (up, down) => this.onSample(up, down),
      () => {
        if (this.stopTraffic === stop) this.stopTraffic = null;
      },
    );
    this.stopTraffic = stop;
  }

  private onSample(up: number, down: number) {
    const connected = this.state.status === "connected";
    const sample: TrafficSample = { t: Date.now(), up: connected ? up : 0, down: connected ? down : 0 };
    this.history.push(sample);
    if (this.history.length > HISTORY) this.history.shift();
    if (connected) {
      this.sessionUp += up;
      this.sessionDown += down;
      this.sessionSeconds += 1;
      this.peakUp = Math.max(this.peakUp, up);
      this.peakDown = Math.max(this.peakDown, down);
      const key = todayKey();
      const day = (this.store.stats.data[key] ??= { date: key, seconds: 0, up: 0, down: 0 });
      day.seconds += 1;
      day.up += up;
      day.down += down;
      if (this.sessionSeconds % 30 === 0) this.store.stats.save();
    }
    const secs = Math.max(1, this.sessionSeconds);
    this.snapshot = {
      current: sample,
      sessionUp: this.sessionUp,
      sessionDown: this.sessionDown,
      sessionSeconds: this.sessionSeconds,
      avgUp: this.sessionUp / secs,
      avgDown: this.sessionDown / secs,
      peakUp: this.peakUp,
      peakDown: this.peakDown,
    };
    this.emit("traffic", this.snapshot);
  }

  // ---------------- speed test ----------------

  async speedTest(): Promise<SpeedTestResult> {
    const latencies: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const r = await fetch("https://speed.cloudflare.com/__down?bytes=0", { cache: "no-store", signal: AbortSignal.timeout(8000) });
      await r.arrayBuffer();
      latencies.push(performance.now() - t0);
    }
    const bytes = 25_000_000;
    const t0 = performance.now();
    const res = await fetch(`https://speed.cloudflare.com/__down?bytes=${bytes}`, { cache: "no-store", signal: AbortSignal.timeout(60000) });
    if (!res.ok || !res.body) throw new Error(`Speed test failed (${res.status})`);
    let received = 0;
    const reader = res.body.getReader();
    // Stop after 12 s on slow links and compute from what we got.
    const deadline = t0 + 12000;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (performance.now() > deadline) {
        await reader.cancel();
        break;
      }
    }
    const secs = (performance.now() - t0) / 1000;
    return { downloadMbps: (received * 8) / secs / 1e6, latencyMs: Math.round(Math.min(...latencies)), at: Date.now() };
  }
}

export async function fetchPublicIp(): Promise<PublicIpInfo | null> {
  try {
    const r = await fetch("https://ipwho.is/", { signal: AbortSignal.timeout(7000) });
    const j = (await r.json()) as { success?: boolean; ip: string; country?: string; country_code?: string; city?: string; connection?: { isp?: string } };
    if (j.success !== false && j.ip) {
      return { ip: j.ip, country: j.country, countryCode: j.country_code, city: j.city, isp: j.connection?.isp };
    }
  } catch {
    /* try fallback */
  }
  try {
    const r = await fetch("https://ipinfo.io/json", { signal: AbortSignal.timeout(7000) });
    const j = (await r.json()) as { ip: string; country?: string; city?: string; org?: string };
    return { ip: j.ip, countryCode: j.country, city: j.city, isp: j.org };
  } catch {
    return null;
  }
}
