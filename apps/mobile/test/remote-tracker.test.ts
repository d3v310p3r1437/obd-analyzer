import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api/http";
import type { CommandView } from "../src/api/schemas";
import {
  DEFAULT_MAX_WAIT_MS,
  errorDelayMs,
  pollDeadline,
  pollDelayMs,
  trackCommand,
} from "../src/remote/tracker";
import { T0, commandView, fakeClock } from "./remote-fixtures";

/** A server that answers the polls from a script (the last answer repeats). */
function scriptedServer(answers: (Partial<CommandView> | Error)[]) {
  const calls: string[] = [];
  let i = 0;
  return {
    calls,
    getCommand(commandId: string) {
      calls.push(commandId);
      const answer = answers[Math.min(i, answers.length - 1)];
      i += 1;
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(commandView({ commandId, ...answer }));
    },
  };
}

describe("poll timing", () => {
  it("polls fast at first, then slower", () => {
    expect([0, 4, 5, 14, 15, 40].map(pollDelayMs)).toEqual([1000, 1000, 2000, 2000, 5000, 5000]);
  });

  it("backs off after errors, at most 15 s", () => {
    expect([1, 2, 3, 4, 10].map(errorDelayMs)).toEqual([2000, 4000, 8000, 15000, 15000]);
  });

  it("stops at the command's expiry plus grace, never later than the maximum wait", () => {
    const view = commandView({ expiresAt: T0 + 30_000 });
    expect(pollDeadline(view, T0)).toBe(T0 + 60_000);
    expect(pollDeadline(commandView({ expiresAt: T0 + 10 * 60_000 }), T0)).toBe(T0 + DEFAULT_MAX_WAIT_MS);
    // An already expired command is still polled briefly for its final status.
    expect(pollDeadline(commandView({ expiresAt: T0 - 60_000 }), T0)).toBe(T0 + 10_000);
  });
});

describe("trackCommand", () => {
  it("follows queued -> sent -> acked -> succeeded and reports each change once", async () => {
    const clock = fakeClock();
    const server = scriptedServer([
      { status: "queued" },
      { status: "sent", updatedAt: T0 + 1 },
      { status: "sent", updatedAt: T0 + 1 },
      { status: "acked", updatedAt: T0 + 2 },
      { status: "succeeded", updatedAt: T0 + 3, result: { batteryMv: 12600 } },
    ]);
    const updates: string[] = [];
    const end = await trackCommand(
      { getCommand: (id) => server.getCommand(id), now: clock.now, sleep: clock.sleep },
      commandView(),
      (v) => updates.push(v.status),
      new AbortController().signal,
    );
    expect(end.kind).toBe("final");
    expect(end.view.status).toBe("succeeded");
    expect(updates).toEqual(["sent", "acked", "succeeded"]);
    expect(server.calls).toHaveLength(5);
  });

  it("does not poll a command that is already final", async () => {
    const clock = fakeClock();
    const server = scriptedServer([{ status: "succeeded" }]);
    const end = await trackCommand(
      { getCommand: (id) => server.getCommand(id), now: clock.now, sleep: clock.sleep },
      commandView({ status: "rejected", reason: "SPEED_UNKNOWN" }),
      () => undefined,
      new AbortController().signal,
    );
    expect(end).toMatchObject({ kind: "final", view: { status: "rejected", reason: "SPEED_UNKNOWN" } });
    expect(server.calls).toHaveLength(0);
  });

  it("times out when no final status comes before the deadline and never resends", async () => {
    const clock = fakeClock();
    const server = scriptedServer([{ status: "sent" }]);
    const end = await trackCommand(
      { getCommand: (id) => server.getCommand(id), now: clock.now, sleep: clock.sleep },
      commandView({ expiresAt: T0 + 30_000 }),
      () => undefined,
      new AbortController().signal,
    );
    expect(end.kind).toBe("timed_out");
    expect(clock.t).toBeLessThanOrEqual(T0 + 60_000);
    expect(clock.t).toBeGreaterThan(T0 + 50_000);
  });

  it("gives up as lost after repeated network errors", async () => {
    const clock = fakeClock();
    const server = scriptedServer([new ApiError("network")]);
    const end = await trackCommand(
      { getCommand: (id) => server.getCommand(id), now: clock.now, sleep: clock.sleep },
      commandView({ expiresAt: T0 + 10 * 60_000 }),
      () => undefined,
      new AbortController().signal,
      { maxConsecutiveErrors: 3 },
    );
    expect(end).toMatchObject({ kind: "lost", error: "network" });
    expect(server.calls).toHaveLength(3);
    expect(clock.sleeps).toEqual([1000, 2000, 4000]);
  });

  it("recovers from a single failed poll", async () => {
    const clock = fakeClock();
    const server = scriptedServer([new ApiError("timeout"), { status: "succeeded" }]);
    const end = await trackCommand(
      { getCommand: (id) => server.getCommand(id), now: clock.now, sleep: clock.sleep },
      commandView(),
      () => undefined,
      new AbortController().signal,
    );
    expect(end.kind).toBe("final");
  });

  it("stops at once when the session or the command is gone", async () => {
    for (const [err, code] of [
      [new ApiError("no_session"), "no_session"],
      [new ApiError("unauthorized", { status: 401 }), "no_session"],
      [new ApiError("not_found", { status: 404 }), "not_found"],
    ] as const) {
      const clock = fakeClock();
      const server = scriptedServer([err]);
      const end = await trackCommand(
        { getCommand: (id) => server.getCommand(id), now: clock.now, sleep: clock.sleep },
        commandView(),
        () => undefined,
        new AbortController().signal,
      );
      expect(end).toMatchObject({ kind: "error", error: code });
      expect(server.calls).toHaveLength(1);
    }
  });

  it("ignores an answer about another command", async () => {
    const clock = fakeClock();
    let n = 0;
    const end = await trackCommand(
      {
        getCommand: () => {
          n += 1;
          return Promise.resolve(
            n === 1
              ? commandView({ commandId: "other", status: "succeeded" })
              : commandView({ status: "failed" }),
          );
        },
        now: clock.now,
        sleep: clock.sleep,
      },
      commandView(),
      () => undefined,
      new AbortController().signal,
    );
    expect(end).toMatchObject({ kind: "final", view: { commandId: "cmd-1", status: "failed" } });
  });

  it("stops when cancelled", async () => {
    const clock = fakeClock();
    const ac = new AbortController();
    const server = scriptedServer([{ status: "sent" }]);
    const end = await trackCommand(
      {
        getCommand: (id) => {
          ac.abort();
          return server.getCommand(id);
        },
        now: clock.now,
        sleep: clock.sleep,
      },
      commandView(),
      () => undefined,
      ac.signal,
    );
    expect(end.kind).toBe("cancelled");
    expect(server.calls).toHaveLength(1);
  });
});
