// Real CoreDriver: runs sing-box processes (see engine.ts for the contract).

import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { ClashApi, CoreProcess, corePath, freePort, randomSecret, tunnelCorePath } from "./core";
import type { CoreDriver, CoreHandle, StartRequest, StartResult } from "./engine";
import { buildBlockerConfig, buildTunnelConfig, PROXY_TAG, tunSlot } from "./singbox-config";

const API_READY_TIMEOUT = 10_000;
const TUN_READY_TIMEOUT = 5_000;

/** True once an interface carries the slot's TUN address. */
function tunIsUp(address: string): boolean {
  for (const list of Object.values(networkInterfaces())) {
    if (list?.some((a) => a.address === address)) return true;
  }
  return false;
}

async function waitFor(check: () => boolean, timeoutMs: number, alive: () => boolean): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && alive()) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

export class SingBoxDriver implements CoreDriver {
  constructor(private log: (level: "info" | "warn" | "error", msg: string) => void) {}

  available(): boolean {
    return existsSync(corePath());
  }

  async start(req: StartRequest): Promise<StartResult> {
    const port = await freePort();
    const secret = randomSecret();
    const opts = { clashPort: port, clashSecret: secret, logLevel: "warn", slot: req.slot };
    const config =
      req.mode === "tunnel" && req.profile ? buildTunnelConfig(req.profile, req.settings, opts) : buildBlockerConfig(req.settings, opts);
    let stopped = false;
    const proc = new CoreProcess({
      exe: tunnelCorePath(),
      name: `${req.mode}-${req.slot}`,
      config,
      onLog: req.onLog,
      onExit: (code) => {
        if (!stopped) req.onExit(code);
      },
    });
    proc.start();
    const api = new ClashApi(port, secret);
    const ready = await api.ready(API_READY_TIMEOUT);
    if (!ready || !proc.running) {
      stopped = true;
      const error = proc.lastError() || "sing-box failed to start";
      await proc.stop();
      return { ok: false, error };
    }
    // The control API can answer a moment before the TUN interface is configured.
    // A replacement core only counts as ready once it actually captures traffic.
    const addr = tunSlot(req.slot).inet4;
    if (!(await waitFor(() => tunIsUp(addr), TUN_READY_TIMEOUT, () => proc.running))) {
      if (!proc.running) {
        stopped = true;
        const error = proc.lastError() || "sing-box exited while starting";
        await proc.stop();
        return { ok: false, error };
      }
      this.log("warn", `TUN interface ${addr} not visible after ${TUN_READY_TIMEOUT / 1000}s; continuing`);
    }
    const core: CoreHandle = {
      mode: req.mode,
      slot: req.slot,
      get running() {
        return !stopped && proc.running;
      },
      delay: (url, timeout) => api.delay(PROXY_TAG, url, timeout),
      closeAllConnections: () => api.closeAllConnections(),
      streamTraffic: (onSample, onEnd) => api.streamTraffic(onSample, onEnd),
      lastError: () => proc.lastError(),
      stop: async (handover) => {
        stopped = true;
        await proc.stop(handover ? "SIGKILL" : "SIGTERM");
      },
    };
    return { ok: true, core };
  }
}
