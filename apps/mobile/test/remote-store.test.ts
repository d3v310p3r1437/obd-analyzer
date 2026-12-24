import { hexToBytes } from "@obda/core";
import { describe, expect, it } from "vitest";
import type { CommandRequestBody, CommandsApi } from "../src/api/endpoints";
import { ApiError } from "../src/api/http";
import type { CommandView } from "../src/api/schemas";
import { createRemoteStore } from "../src/remote/remote-store";
import { createSmsSigner } from "../src/remote/sms";
import type { SmsComposer } from "../src/remote/sms-composer";
import type { StepUpAuthenticator } from "../src/remote/step-up";
import {
  DEVICE_ID,
  T0,
  commandView,
  fakeClock,
  fakeStepUp,
  memoryCounterStore,
  memoryKeyStore,
  memoryPhoneStore,
  smsVectors,
} from "./remote-fixtures";

const PROMPT = { message: "confirm", cancelLabel: "cancel" };

/** Commands API double: POST answers from `post`, polls walk through `polls`. */
function fakeApi(opts: {
  post?: (body: CommandRequestBody) => Promise<CommandView>;
  polls?: Partial<CommandView>[];
}) {
  const posts: CommandRequestBody[] = [];
  let poll = 0;
  const api: CommandsApi & { posts: CommandRequestBody[] } = {
    posts,
    sendCommand: (_deviceId, body) => {
      posts.push(body);
      return opts.post ? opts.post(body) : Promise.resolve(commandView({ command: body.command }));
    },
    getCommand: (_deviceId, commandId) => {
      const list = opts.polls ?? [{ status: "succeeded" }];
      const next = list[Math.min(poll, list.length - 1)];
      poll += 1;
      // The server keeps the posted command's name.
      return Promise.resolve(commandView({ commandId, command: posts.at(-1)?.command ?? "LOCK", ...next }));
    },
    listCommands: () => Promise.resolve({ items: [], nextCursor: null }),
  };
  return api;
}

function composer(result: "sent" | "cancelled" | "unknown" = "sent") {
  const sent: { to: string; text: string }[] = [];
  const c: SmsComposer & { sent: typeof sent } = {
    sent,
    isAvailable: () => Promise.resolve(true),
    compose: (to, text) => {
      sent.push({ to, text });
      return Promise.resolve(result);
    },
  };
  return c;
}

function setup(
  overrides: {
    api?: ReturnType<typeof fakeApi>;
    stepUp?: StepUpAuthenticator & { prompts: number };
    withKey?: boolean;
    phone?: string;
    webClient?: boolean;
  } = {},
) {
  const clock = fakeClock();
  const api = overrides.api ?? fakeApi({});
  const stepUp = overrides.stepUp ?? fakeStepUp();
  const credential = { kid: smsVectors.kid, key: hexToBytes(smsVectors.K_user_hex) };
  const keys = memoryKeyStore(overrides.withKey === false ? {} : { [DEVICE_ID]: credential });
  const counters = memoryCounterStore();
  const sms = composer();
  const store = createRemoteStore({
    api,
    stepUp,
    signer: createSmsSigner({ keys, counters, now: clock.now }),
    keys,
    phones: memoryPhoneStore(overrides.phone ? { [DEVICE_ID]: overrides.phone } : {}),
    composer: sms,
    now: clock.now,
    sleep: clock.sleep,
    random: (n) => new Uint8Array(n).fill(7),
    ...(overrides.webClient !== undefined ? { webClient: overrides.webClient } : {}),
  });
  return { store, api, stepUp, clock, counters, sms };
}

describe("remote store: sending commands", () => {
  it("the web build sends no UNLOCK or engine command and asks for no confirmation", async () => {
    const s = setup({ webClient: true });
    await s.store.getState().open(DEVICE_ID);
    for (const command of ["UNLOCK", "ENGINE_START", "ENGINE_STOP"] as const) {
      await s.store.getState().send(command, { prompt: PROMPT });
      expect(s.store.getState().current?.error).toBe("web_client");
    }
    expect(s.api.posts).toEqual([]);
    expect(s.stepUp.prompts).toBe(0);
  });

  it("sends a low-risk command without a step-up and tracks it to the end", async () => {
    const { store, api, stepUp } = setup({
      api: fakeApi({ polls: [{ status: "acked" }, { status: "succeeded" }] }),
    });
    await store.getState().open(DEVICE_ID);
    await store.getState().send("LOCK", { prompt: PROMPT });
    expect(stepUp.prompts).toBe(0);
    expect(api.posts).toEqual([{ command: "LOCK", idempotencyKey: "H".repeat(24) }]);
    expect(store.getState().current).toMatchObject({ phase: "final", view: { status: "succeeded" } });
    expect(store.getState().history.items[0]?.status).toBe("succeeded");
  });

  it("asks for biometrics/PIN before UNLOCK and only then sends confirm: true", async () => {
    const { store, api, stepUp } = setup();
    await store.getState().open(DEVICE_ID);
    await store.getState().send("UNLOCK", { prompt: PROMPT });
    expect(stepUp.prompts).toBe(1);
    expect(api.posts[0]).toMatchObject({ command: "UNLOCK", confirm: true });
  });

  it("sends nothing when the step-up is cancelled or nothing is enrolled", async () => {
    const cancelled = setup({ stepUp: fakeStepUp("ready", { ok: false, reason: "cancelled" }) });
    await cancelled.store.getState().open(DEVICE_ID);
    await cancelled.store.getState().send("ENGINE_STOP", { prompt: PROMPT });
    expect(cancelled.api.posts).toHaveLength(0);
    expect(cancelled.store.getState().current).toMatchObject({ phase: "error", error: "step_up_cancelled" });

    const none = setup({ stepUp: fakeStepUp("not_enrolled") });
    await none.store.getState().open(DEVICE_ID);
    expect(none.store.getState().stepUp).toBe("not_enrolled");
    await none.store.getState().send("UNLOCK", { prompt: PROMPT });
    expect(none.api.posts).toHaveLength(0);
    expect(none.stepUp.prompts).toBe(0);
    expect(none.store.getState().current?.error).toBe("step_up_not_enrolled");
  });

  it("sends ENGINE_START only with the garage acknowledgement", async () => {
    const { store, api } = setup();
    await store.getState().open(DEVICE_ID);
    await store.getState().send("ENGINE_START", { prompt: PROMPT });
    expect(api.posts).toHaveLength(0);
    expect(store.getState().current?.error).toBe("garage_ack_required");
    await store.getState().send("ENGINE_START", { garageAck: true, prompt: PROMPT });
    expect(api.posts[0]).toEqual({
      command: "ENGINE_START",
      params: { garage_ack: true },
      confirm: true,
      idempotencyKey: "H".repeat(24),
    });
    expect(store.getState().lastRemoteStartAt).toBe(T0);
  });

  it("retries a failed POST with the same body and idempotency key, without a new step-up", async () => {
    let n = 0;
    const api = fakeApi({
      post: (body) => {
        n += 1;
        return n === 1
          ? Promise.reject(new ApiError("network"))
          : Promise.resolve(commandView({ command: body.command }));
      },
    });
    const { store, stepUp } = setup({ api });
    await store.getState().open(DEVICE_ID);
    await store.getState().send("UNLOCK", { prompt: PROMPT });
    expect(store.getState().current).toMatchObject({ phase: "send_failed", error: "network" });
    await store.getState().retry();
    expect(api.posts).toHaveLength(2);
    expect(api.posts[1]).toBe(api.posts[0]);
    expect(stepUp.prompts).toBe(1);
    expect(store.getState().current?.phase).toBe("final");
  });

  it("does not offer a retry for a refusal, and learns unsupported commands", async () => {
    const api = fakeApi({
      post: () =>
        Promise.reject(new ApiError("bad_request", { status: 400, serverCode: "command_unsupported" })),
    });
    const { store } = setup({ api });
    await store.getState().open(DEVICE_ID);
    await store.getState().send("MIRROR_FOLD", { prompt: PROMPT });
    expect(store.getState().current).toMatchObject({ phase: "error", error: "unsupported" });
    expect(store.getState().unsupported).toEqual(["MIRROR_FOLD"]);
    await store.getState().retry();
    expect(api.posts).toHaveLength(1);
  });

  it("learns that the remote-start module is missing from a device rejection", async () => {
    const api = fakeApi({
      post: (body) =>
        Promise.resolve(
          commandView({ command: body.command, status: "rejected", reason: "NO_REMOTE_START_MODULE" }),
        ),
    });
    const { store } = setup({ api });
    await store.getState().open(DEVICE_ID);
    await store.getState().send("ENGINE_START", { garageAck: true, prompt: PROMPT });
    expect(store.getState().remoteStart).toBe("absent");
  });

  it("forgets everything on clear (sign-out)", async () => {
    const { store } = setup();
    await store.getState().open(DEVICE_ID);
    await store.getState().send("LOCK", { prompt: PROMPT });
    store.getState().clear();
    expect(store.getState()).toMatchObject({ deviceId: null, current: null, history: { items: [] } });
  });
});

describe("remote store: SMS fallback", () => {
  it("is 'not configured' without a K_user and asks for nothing", async () => {
    const { store, stepUp, sms } = setup({ withKey: false, phone: "+97699112233" });
    await store.getState().open(DEVICE_ID);
    expect(store.getState().sms.configured).toBe(false);
    await store.getState().sendSms("LOCK", PROMPT);
    expect(store.getState().sms.error).toBe("not_configured");
    expect(stepUp.prompts).toBe(0);
    expect(sms.sent).toHaveLength(0);
  });

  it("needs the device's phone number first", async () => {
    const { store } = setup();
    await store.getState().open(DEVICE_ID);
    await store.getState().sendSms("LOCK", PROMPT);
    expect(store.getState().sms.error).toBe("no_phone");
    expect(await store.getState().savePhone("12")).toBe(false);
    expect(store.getState().sms.error).toBe("invalid_phone");
    expect(await store.getState().savePhone("9911 2233")).toBe(true);
    expect(store.getState().sms.phone).toBe("+97699112233");
  });

  it("asks for a step-up before every SMS, even a low-risk one, then opens the composer", async () => {
    const { store, stepUp, sms, counters, clock } = setup({ phone: "+97699112233" });
    await store.getState().open(DEVICE_ID);
    await store.getState().sendSms("STATUS", PROMPT);
    expect(stepUp.prompts).toBe(1);
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]?.to).toBe("+97699112233");
    // The counter is at least the phone's unix seconds (command-protocol §9.2).
    const ctr = Math.floor(clock.now() / 1000);
    expect(sms.sent[0]?.text).toMatch(new RegExp(`^1\\.STA\\.7f3a1\\.${ctr}\\.\\d+\\.[A-Za-z0-9_-]{22}$`));
    expect(store.getState().sms.pending).toEqual({ command: "STATUS", ctr, composed: "sent" });
    expect(counters.values.get(`${DEVICE_ID}.${smsVectors.kid}`)).toBe(ctr);
  });

  it("builds no SMS and spends no counter when the step-up fails", async () => {
    const { store, sms, counters } = setup({
      phone: "+97699112233",
      stepUp: fakeStepUp("ready", { ok: false, reason: "failed" }),
    });
    await store.getState().open(DEVICE_ID);
    await store.getState().sendSms("UNLOCK", PROMPT);
    expect(store.getState().sms.error).toBe("step_up_failed");
    expect(sms.sent).toHaveLength(0);
    expect(counters.values.size).toBe(0);
  });

  it("never sends ENGINE_START over SMS", async () => {
    const { store, stepUp } = setup({ phone: "+97699112233" });
    await store.getState().open(DEVICE_ID);
    await store.getState().sendSms("ENGINE_START", PROMPT);
    expect(store.getState().sms.error).toBe("not_allowed");
    expect(stepUp.prompts).toBe(0);
  });

  it("checks a pasted device reply against the pending SMS", async () => {
    const { store, clock } = setup({ phone: "+97699112233" });
    clock.t = 1_727_600_000_000;
    await store.getState().open(DEVICE_ID);
    const reply = smsVectors.reply_vectors.find((r) => r.cmd === "LCK");
    if (!reply) throw new Error("no LCK reply vector");
    // Pretend this phone's pending SMS is the vector's request.
    store.setState((s) => ({
      sms: { ...s.sms, pending: { command: "LOCK", ctr: reply.ctr, composed: "sent" } },
    }));
    await store.getState().checkReply(reply.sms);
    expect(store.getState().sms.reply).toEqual({ ok: true, status: reply.status, data: reply.data });
    await store.getState().checkReply("hello");
    expect(store.getState().sms.reply).toEqual({ ok: false, error: "format" });
  });
});
