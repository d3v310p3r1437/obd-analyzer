// What the remote-control screen shows for the command in progress (pure: i18n keys and params).

import type { PositionE7 } from "../map/links";
import { formatVolts } from "../telematics/alerts";
import type { CurrentCommand } from "./remote-store";
import { type StatusTone, reasonKey, statusKey, statusTone } from "./status";

export interface ResultLine {
  key: string;
  params?: Record<string, string | number>;
}

export interface CurrentView {
  /** `remote.command.<CODE>` */
  commandKey: string;
  /** A phase text (`remote.phase.*`) before the server answered, else the status text. */
  statusKey: string;
  reasonKey: string | null;
  errorKey: string | null;
  tone: StatusTone;
  canRetry: boolean;
  canRefresh: boolean;
  canDismiss: boolean;
  retryAfterSeconds: number | null;
  result: ResultLine[];
  position: PositionE7 | null;
}

function intIn(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * STATUS/LOCATE results. The result object's format is not fixed by the contract yet, so only these
 * well-known fields are read (each checked on its own) and anything else is ignored.
 */
export function summarizeResult(result: Record<string, unknown> | null | undefined): {
  lines: ResultLine[];
  position: PositionE7 | null;
} {
  if (!result) return { lines: [], position: null };
  const lines: ResultLine[] = [];
  const batteryMv = intIn(result.batteryMv, 0, 60_000);
  const locked = bool(result.locked);
  const engineRunning = bool(result.engineRunning);
  const ignition = bool(result.ignition);
  const latE7 = intIn(result.latE7, -900_000_000, 900_000_000);
  const lonE7 = intIn(result.lonE7, -1_800_000_000, 1_800_000_000);
  if (batteryMv !== undefined)
    lines.push({ key: "remote.result.battery", params: { volts: formatVolts(batteryMv) } });
  if (locked !== undefined) lines.push({ key: locked ? "remote.result.locked" : "remote.result.unlocked" });
  if (engineRunning !== undefined) {
    lines.push({ key: engineRunning ? "remote.result.engineOn" : "remote.result.engineOff" });
  }
  if (ignition !== undefined)
    lines.push({ key: ignition ? "remote.result.ignitionOn" : "remote.result.ignitionOff" });
  const position = latE7 !== undefined && lonE7 !== undefined ? { latE7, lonE7 } : null;
  return { lines, position };
}

export function describeCurrent(current: CurrentCommand): CurrentView {
  const view = current.view;
  let key: string;
  if (current.phase === "step_up" || current.phase === "sending" || current.phase === "send_failed") {
    key = `remote.phase.${current.phase}`;
  } else if (current.phase === "timed_out" || current.phase === "lost") {
    key = `remote.phase.${current.phase}`;
  } else if (view) {
    key = statusKey(view.status);
  } else {
    key = "remote.phase.error";
  }
  let tone: StatusTone = view ? statusTone(view.status) : "pending";
  if (current.phase === "error" || current.phase === "send_failed") tone = "failure";
  const summary =
    current.phase === "final" && view?.status === "succeeded"
      ? summarizeResult(view.result)
      : { lines: [], position: null };
  const busy = current.phase === "step_up" || current.phase === "sending";
  return {
    commandKey: `remote.command.${current.command}`,
    statusKey: key,
    reasonKey: view && current.phase === "final" ? reasonKey(view.reason) : null,
    errorKey: current.error !== null ? `remote.error.${current.error}` : null,
    tone,
    canRetry: current.phase === "send_failed",
    canRefresh: current.phase === "timed_out" || current.phase === "lost",
    canDismiss: !busy,
    retryAfterSeconds: current.retryAfterSeconds,
    result: summary.lines,
    position: summary.position,
  };
}
