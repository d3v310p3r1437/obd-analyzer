import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import en from "../src/i18n/locales/en.json";
import mn from "../src/i18n/locales/mn.json";
import {
  COMMAND_STATUSES,
  KNOWN_REASONS,
  isFinalStatus,
  reasonKey,
  statusKey,
  statusTone,
} from "../src/remote/status";
import { describeCurrent, summarizeResult } from "../src/remote/view";
import { commandView, repoRoot } from "./remote-fixtures";

function lookup(res: object, key: string): unknown {
  return key.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], res);
}

/** Reason names the firmware reports (interlocks, MQTT and SMS verification, SMS reply statuses). */
function firmwareReasonNames(): string[] {
  const dir = `${repoRoot}firmware/components/cmd/src/`;
  const interlock = readFileSync(`${dir}cmd_interlock.c`, "utf8");
  const names = [...interlock.matchAll(/\[OBDA_IL_[A-Z_]+\]\s*=\s*"([A-Z_]+)"/g)].map((m) => m[1] as string);
  for (const file of ["cmd_mqtt.c", "cmd_sms.c"]) {
    const src = readFileSync(`${dir}${file}`, "utf8");
    names.push(...[...src.matchAll(/return "([A-Z_]+)";/g)].map((m) => m[1] as string));
  }
  return names.filter((n) => n !== "OK" && n !== "ALLOW");
}

describe("status texts", () => {
  it("has a final/pending split matching the contract", () => {
    expect(COMMAND_STATUSES.filter(isFinalStatus)).toEqual(["succeeded", "rejected", "failed", "expired"]);
    expect(isFinalStatus("something_new")).toBe(false);
  });

  it("gives every status a text, and unknown statuses a generic one", () => {
    expect(statusKey("acked")).toBe("remote.status.acked");
    expect(statusKey("something_new")).toBe("remote.status.unknown");
    expect(statusTone("succeeded")).toBe("success");
    expect(statusTone("expired")).toBe("failure");
    expect(statusTone("sent")).toBe("pending");
  });
});

describe("reason texts", () => {
  it("maps known codes case-insensitively and unknown codes to a generic text", () => {
    expect(reasonKey("SPEED_UNKNOWN")).toBe("remote.reason.SPEED_UNKNOWN");
    expect(reasonKey("garage_ack_missing")).toBe("remote.reason.GARAGE_ACK_MISSING");
    expect(reasonKey("SOMETHING_ELSE")).toBe("remote.reason.generic");
    expect(reasonKey("<b>x</b>")).toBe("remote.reason.generic");
    expect(reasonKey(null)).toBeNull();
    expect(reasonKey(" ")).toBeNull();
  });

  it("has a text for every reason name the firmware reports", () => {
    const names = firmwareReasonNames();
    expect(names.length).toBeGreaterThan(30);
    for (const name of names) expect(KNOWN_REASONS as readonly string[], name).toContain(name);
  });

  it("has mn and en texts for every status, reason and error key the screen uses", () => {
    const keys = [
      ...COMMAND_STATUSES.map((s) => statusKey(s)),
      "remote.status.unknown",
      ...KNOWN_REASONS.map((r) => `remote.reason.${r}`),
      "remote.reason.generic",
    ];
    for (const key of keys) {
      expect(typeof lookup(mn, key), `mn:${key}`).toBe("string");
      expect(typeof lookup(en, key), `en:${key}`).toBe("string");
    }
  });
});

describe("current command view", () => {
  it("shows the phase before the server answered", () => {
    const v = describeCurrent({
      command: "UNLOCK",
      phase: "step_up",
      view: null,
      error: null,
      retryAfterSeconds: null,
    });
    expect(v).toMatchObject({ statusKey: "remote.phase.step_up", canDismiss: false, canRetry: false });
  });

  it("shows the status, reason and the retry/refresh options", () => {
    const rejected = describeCurrent({
      command: "LOCK",
      phase: "final",
      view: commandView({ status: "rejected", reason: "SPEED_NOT_ZERO" }),
      error: null,
      retryAfterSeconds: null,
    });
    expect(rejected).toMatchObject({
      commandKey: "remote.command.LOCK",
      statusKey: "remote.status.rejected",
      reasonKey: "remote.reason.SPEED_NOT_ZERO",
      tone: "failure",
      canDismiss: true,
    });
    const failed = describeCurrent({
      command: "LOCK",
      phase: "send_failed",
      view: null,
      error: "network",
      retryAfterSeconds: null,
    });
    expect(failed).toMatchObject({ canRetry: true, errorKey: "remote.error.network", tone: "failure" });
    const timedOut = describeCurrent({
      command: "LOCK",
      phase: "timed_out",
      view: commandView({ status: "sent" }),
      error: null,
      retryAfterSeconds: null,
    });
    expect(timedOut).toMatchObject({
      statusKey: "remote.phase.timed_out",
      canRefresh: true,
      canRetry: false,
    });
  });

  it("reads only well-formed STATUS/LOCATE result fields", () => {
    expect(summarizeResult({ batteryMv: 12600, locked: true, latE7: 479184000, lonE7: 1069177000 })).toEqual({
      lines: [
        { key: "remote.result.battery", params: { volts: expect.any(String) } },
        { key: "remote.result.locked" },
      ],
      position: { latE7: 479184000, lonE7: 1069177000 },
    });
    expect(summarizeResult({ batteryMv: "12.6", locked: "yes", latE7: 1.5, lonE7: 0 })).toEqual({
      lines: [],
      position: null,
    });
    expect(summarizeResult(null)).toEqual({ lines: [], position: null });
  });
});
