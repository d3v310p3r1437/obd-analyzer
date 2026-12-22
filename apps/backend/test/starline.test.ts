import { describe, expect, it } from "vitest";
import {
  StarlineProvider,
  type StarlineAction,
  type StarlineClient,
  type StarlineState,
} from "../src/remote-start/starline.js";

class FakeClient implements StarlineClient {
  calls: StarlineAction[] = [];
  constructor(
    public stateValue: StarlineState = { engine: "off", moving: "no" },
    public result: "accepted" | "rejected" | "throw" | "hang" = "accepted",
  ) {}
  state(): Promise<StarlineState> {
    return Promise.resolve(this.stateValue);
  }
  execute(_id: string, action: StarlineAction, signal: AbortSignal): Promise<"accepted" | "rejected"> {
    this.calls.push(action);
    if (this.result === "throw") return Promise.reject(new Error("network"));
    if (this.result === "hang") {
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    }
    return Promise.resolve(this.result);
  }
}

const on = { enabled: true, timeoutMs: 50 };

describe("StarLine adapter", () => {
  it("is off by default and without a client", async () => {
    const client = new FakeClient();
    expect(await new StarlineProvider({ enabled: false, timeoutMs: 50 }, client).run("123", "start")).toEqual(
      {
        status: "refused",
        reason: "DISABLED",
      },
    );
    expect(await new StarlineProvider(on, null).run("123", "start")).toEqual({
      status: "refused",
      reason: "DISABLED",
    });
    expect(client.calls).toEqual([]);
  });

  it("starts a parked car with the engine off, once", async () => {
    const client = new FakeClient();
    expect(await new StarlineProvider(on, client).run("123456", "start")).toEqual({ status: "accepted" });
    expect(client.calls).toEqual(["start"]);
  });

  it("refuses without calling when the state is unsafe or unknown", async () => {
    const cases: [StarlineState, StarlineAction, string][] = [
      [{ engine: "running", moving: "no" }, "start", "ENGINE_RUNNING"],
      [{ engine: "off", moving: "no" }, "stop", "ENGINE_NOT_RUNNING"],
      [{ engine: "unknown", moving: "no" }, "start", "ENGINE_STATE_UNKNOWN"],
      [{ engine: "off", moving: "yes" }, "start", "MOVING"],
      [{ engine: "off", moving: "unknown" }, "start", "SPEED_UNKNOWN"],
      [{ engine: "running", moving: "unknown" }, "stop", "SPEED_UNKNOWN"],
    ];
    for (const [state, action, reason] of cases) {
      const client = new FakeClient(state);
      expect(await new StarlineProvider(on, client).run("1", action)).toEqual({ status: "refused", reason });
      expect(client.calls).toEqual([]);
    }
  });

  it("rejects a malformed device id", async () => {
    const client = new FakeClient();
    for (const id of ["", "12a", "1".repeat(21), "../1"]) {
      expect(await new StarlineProvider(on, client).run(id, "start")).toEqual({
        status: "refused",
        reason: "INVALID_DEVICE",
      });
    }
    expect(client.calls).toEqual([]);
  });

  it("never retries a failed or timed-out call", async () => {
    for (const [result, reason] of [
      ["rejected", "REJECTED"],
      ["throw", "UNAVAILABLE"],
      ["hang", "TIMEOUT"],
    ] as const) {
      const client = new FakeClient({ engine: "off", moving: "no" }, result);
      expect(await new StarlineProvider(on, client).run("7", "start")).toEqual({ status: "failed", reason });
      expect(client.calls).toEqual(["start"]);
    }
  });
});
