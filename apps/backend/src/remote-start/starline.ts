/**
 * StarLine cloud path for ENGINE_START / ENGINE_STOP (docs/specs/remote-start-module.md §4).
 *
 * SECURITY-REVIEW. A StarLine S66/S96 v2 has no wired start input that our device could pulse;
 * it is started through StarLine's own cloud. This module is the adapter the command service will
 * call for such a car, after its own checks (role, engine-start grant, step-up, rate limits).
 *
 * Status: `unverified`. Only a community wrapper's README was read (app id + secret, a per-user
 * StarLine login, a session refreshed about every 4 hours, a per-device "execute command" call).
 * No endpoint, command name or response format is assumed here: the HTTP client is a port
 * (StarlineClient) and no implementation ships until StarLine's own developer documentation is
 * read with the owner's developer key (docs/OWNER-ACTIONS.md). The config refuses to turn it on.
 *
 * Rules kept here whatever the client does:
 *   - one call per request, never retried (a lost reply may still have started the engine);
 *   - a start is refused when StarLine itself reports the engine running or the car moving or
 *     the state unknown, a stop when it reports the engine off (the same rules as our device);
 *   - only fixed reason codes leave this module: never StarLine's own text, ids or tokens.
 */
import { z } from "zod";

export type StarlineAction = "start" | "stop";

/** What StarLine reports about the car, mapped by the client. Unknown = unsafe. */
export interface StarlineState {
  engine: "running" | "off" | "unknown";
  moving: "yes" | "no" | "unknown";
}

/** The HTTP side, to be written once the API is confirmed. Must not log credentials or ids. */
export interface StarlineClient {
  state(deviceId: string, signal: AbortSignal): Promise<StarlineState>;
  /** Sends exactly one command; resolves "accepted" only when StarLine confirmed it took it. */
  execute(deviceId: string, action: StarlineAction, signal: AbortSignal): Promise<"accepted" | "rejected">;
}

export const STARLINE_REASONS = [
  "DISABLED",
  "INVALID_DEVICE",
  "ENGINE_RUNNING",
  "ENGINE_NOT_RUNNING",
  "ENGINE_STATE_UNKNOWN",
  "MOVING",
  "SPEED_UNKNOWN",
  "REJECTED",
  "TIMEOUT",
  "UNAVAILABLE",
] as const;
export type StarlineReason = (typeof STARLINE_REASONS)[number];

export type StarlineOutcome =
  { status: "accepted" } | { status: "refused" | "failed"; reason: StarlineReason };

export interface StarlineConfig {
  enabled: boolean;
  timeoutMs: number;
}

/** A StarLine device id as kept on our vehicle record: digits only. `unverified` format. */
export const starlineDeviceIdSchema = z.string().regex(/^[0-9]{1,20}$/);

export class StarlineProvider {
  constructor(
    private readonly config: StarlineConfig,
    private readonly client: StarlineClient | null,
  ) {}

  get enabled(): boolean {
    return this.config.enabled && this.client !== null;
  }

  async run(deviceId: string, action: StarlineAction): Promise<StarlineOutcome> {
    if (!this.enabled || this.client === null) return { status: "refused", reason: "DISABLED" };
    if (!starlineDeviceIdSchema.safeParse(deviceId).success)
      return { status: "refused", reason: "INVALID_DEVICE" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const state = await this.client.state(deviceId, controller.signal);
      const refusal = checkState(state, action);
      if (refusal !== null) return { status: "refused", reason: refusal };
      const result = await this.client.execute(deviceId, action, controller.signal);
      return result === "accepted" ? { status: "accepted" } : { status: "failed", reason: "REJECTED" };
    } catch {
      // No retry: the command may have reached the car. The caller reports it as failed.
      return { status: "failed", reason: controller.signal.aborted ? "TIMEOUT" : "UNAVAILABLE" };
    } finally {
      clearTimeout(timer);
    }
  }
}

function checkState(state: StarlineState, action: StarlineAction): StarlineReason | null {
  if (state.moving === "yes") return "MOVING";
  if (state.moving !== "no") return "SPEED_UNKNOWN";
  if (state.engine === "unknown") return "ENGINE_STATE_UNKNOWN";
  if (action === "start" && state.engine === "running") return "ENGINE_RUNNING";
  if (action === "stop" && state.engine === "off") return "ENGINE_NOT_RUNNING";
  return null;
}
