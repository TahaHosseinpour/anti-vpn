// The contract between the VPN state machine (vpn.ts) and whatever runs sing-box.
// Kept free of Electron imports so the state machine can be tested with a fake engine.

import type { Profile, Settings } from "../shared/types";

/** "tunnel" routes traffic through a profile; "blocker" captures traffic and drops it (kill switch). */
export type CoreMode = "tunnel" | "blocker";

/**
 * Two TUN "slots" with different interface names and addresses, so a replacement core
 * can come up next to the running one before the old one is stopped (make-before-break).
 */
export type TunSlot = 0 | 1;

export interface CoreHandle {
  readonly mode: CoreMode;
  readonly slot: TunSlot;
  readonly running: boolean;
  /** Real URL delay through the profile, in ms; -1 on failure. */
  delay(url: string, timeoutMs: number): Promise<number>;
  closeAllConnections(): Promise<void>;
  /** Streams {up, down} bytes/s. Returns a stop function. */
  streamTraffic(onSample: (up: number, down: number) => void, onEnd: () => void): () => void;
  lastError(): string;
  /**
   * Stops the process. Never triggers `onExit`.
   * `handover`: another core has already taken over the routes, so the process must not run
   * its own route cleanup (on macOS sing-box deletes routes by destination, which would remove
   * the new core's identical routes and let traffic out). It is killed outright instead.
   */
  stop(handover?: boolean): Promise<void>;
}

export interface StartRequest {
  mode: CoreMode;
  profile?: Profile;
  settings: Settings;
  slot: TunSlot;
  onLog: (line: string) => void;
  /** Called if the process dies on its own (not after `stop()`). */
  onExit: (code: number | null) => void;
}

export type StartResult = { ok: true; core: CoreHandle } | { ok: false; error: string };

export interface CoreDriver {
  /** True when the sing-box binary is installed. */
  available(): boolean;
  /**
   * Starts a core and resolves once it owns traffic: its control API answers and its
   * TUN interface exists. On failure nothing is left running.
   */
  start(req: StartRequest): Promise<StartResult>;
}
