import { base64urlDecode, base64urlEncode, bytesToHex, hexToBytes } from "@obda/core";
import { verifyStepUp } from "@obda/protocol";
import { describe, expect, it, vi } from "vitest";
import type { AuthApi, CommandRequestBody, CommandsApi, SmsKeyApi, StepUpApi } from "../src/api/endpoints";
import { ApiError } from "../src/api/http";
import type {
  CommandView,
  LoginResult,
  SmsKeyGrant,
  SmsKeyStatus,
  StepUpChallenge,
} from "../src/api/schemas";
import { StepUpKeyLockedError, createSessionStore } from "../src/auth/session-store";
import {
  type SessionStepUpKey,
  newStepUpKeyPair,
  parseStepUpKey,
  serializeStepUpKey,
} from "../src/auth/step-up-key";
import { createMemoryTokenStorage } from "../src/auth/token-storage";
import { commandErrorOf } from "../src/remote/request";
import { createRemoteStore } from "../src/remote/remote-store";
import { createServerStepUp } from "../src/remote/server-step-up";
import { createSmsSigner } from "../src/remote/sms";
import { applySmsKeyGrant, credentialFromGrant, reconcileSmsKey, smsKeyPurpose } from "../src/remote/sms-key";
import {
  DEVICE_ID,
  commandView,
  fakeClock,
  fakeStepUp,
  memoryCounterStore,
  memoryKeyStore,
  memoryPhoneStore,
  smsVectors,
} from "./remote-fixtures";
import { AT, NOW, RT } from "./telematics-fixtures";

const PROMPT = { message: "confirm", cancelLabel: "cancel" };
const seeded = (b: number) => (n: number) => new Uint8Array(n).fill(b);
const SESSION = "4b1f3c1e-2a7d-4b52-8f6e-0c9d1a2b3c4d";
const KID = "ab12cd34";

function sessionKey(): SessionStepUpKey & { publicKey: Uint8Array } {
  const pair = newStepUpKeyPair(seeded(9));
  if (!pair) throw new Error("no key");
  return {
    sessionId: SESSION,
    userId: "u1",
    secretKey: pair.secretKey,
    publicKey: base64urlDecode(pair.publicKey),
  };
}

let challengeN = 0;
function fakeStepUpApi(fail?: ApiError) {
  const issued: StepUpChallenge[] = [];
  const api: StepUpApi & { issued: StepUpChallenge[]; purposes: string[] } = {
    issued,
    purposes: [],
    challenge: (purpose) => {
      api.purposes.push(purpose);
      if (fail) return Promise.reject(fail);
      challengeN += 1;
      const c = {
        challengeId: `00000000-0000-4000-8000-${String(challengeN).padStart(12, "0")}`,
        nonce: base64urlEncode(new Uint8Array(32).fill(challengeN)),
        expiresAt: NOW + 60_000,
      };
      issued.push(c);
      return Promise.resolve(c);
    },
  };
  return api;
}

describe("session step-up key", () => {
  it("is made only with a CSPRNG and round-trips through the secure store format", () => {
    expect(newStepUpKeyPair(null)).toBeNull();
    expect(newStepUpKeyPair(() => new Uint8Array(10))).toBeNull();
    const pair = newStepUpKeyPair(seeded(1));
    expect(pair?.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    const key = { sessionId: "s1", userId: "u1", secretKey: pair?.secretKey ?? new Uint8Array(32) };
    const back = parseStepUpKey(serializeStepUpKey(key));
    expect(back && bytesToHex(back.secretKey)).toBe(bytesToHex(key.secretKey));
    for (const bad of [
      null,
      "",
      "{}",
      "not json",
      JSON.stringify({ v: 2, sessionId: "s", userId: "u", sk: "x" }),
    ]) {
      expect(parseStepUpKey(bad)).toBeNull();
    }
  });

  it("is sent at sign-in, kept only when the server enrolled it, and dropped at sign-out", async () => {
    const login = (enrolled: boolean | undefined): LoginResult => ({
      sessionId: "s1",
      accessToken: AT,
      accessTokenExpiresAt: NOW + 900_000,
      refreshToken: RT,
      refreshTokenExpiresAt: NOW + 86_400_000,
      userId: "u1",
      isNewUser: false,
      ...(enrolled !== undefined ? { stepUpEnrolled: enrolled } : {}),
    });
    for (const enrolled of [true, false, undefined]) {
      const verifyOtp = vi.fn<AuthApi["verifyOtp"]>(() => Promise.resolve(login(enrolled)));
      const api: AuthApi = {
        requestOtp: () => Promise.resolve({ retryAfterSeconds: 60, expiresInSeconds: 300 }),
        verifyOtp,
        refresh: () => Promise.reject(new ApiError("network")),
        logout: () => Promise.resolve(),
      };
      const keyStorage = createMemoryTokenStorage();
      const store = createSessionStore({
        api,
        storage: createMemoryTokenStorage(),
        now: () => NOW,
        stepUpKeys: { storage: keyStorage, random: seeded(3) },
      });
      await store.getState().init();
      await store.getState().requestCode("99112233");
      await store.getState().verifyCode("123456");
      const sent = verifyOtp.mock.calls[0]?.[0];
      expect(sent?.stepUpPublicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
      const key = await store.getState().stepUpKey();
      if (enrolled === true) {
        expect(key?.sessionId).toBe("s1");
        expect(keyStorage.peek()).not.toContain(sent?.stepUpPublicKey ?? "x");
      } else {
        expect(key).toBeNull();
      }
      // A key stored for another session is never used.
      if (enrolled === true) {
        await keyStorage.save(serializeStepUpKey({ ...(key as SessionStepUpKey), sessionId: "other" }));
        expect(await store.getState().stepUpKey()).toBeNull();
      }
      await store.getState().signOut();
      expect(keyStorage.peek()).toBeNull();
      expect(await store.getState().stepUpKey()).toBeNull();
    }
  });

  it("a cancelled prompt guarding the key is not a missing key", async () => {
    const api: AuthApi = {
      requestOtp: () => Promise.resolve({ retryAfterSeconds: 60, expiresInSeconds: 300 }),
      verifyOtp: () =>
        Promise.resolve({
          sessionId: "s1",
          accessToken: AT,
          accessTokenExpiresAt: NOW + 900_000,
          refreshToken: RT,
          refreshTokenExpiresAt: NOW + 86_400_000,
          userId: "u1",
          isNewUser: false,
          stepUpEnrolled: true,
        }),
      refresh: () => Promise.reject(new ApiError("network")),
      logout: () => Promise.resolve(),
    };
    const keyStorage = createMemoryTokenStorage();
    const store = createSessionStore({
      api,
      storage: createMemoryTokenStorage(),
      now: () => NOW,
      stepUpKeys: {
        storage: { ...keyStorage, load: () => Promise.reject(new Error("User canceled")) },
        random: seeded(3),
      },
    });
    await store.getState().init();
    await store.getState().requestCode("99112233");
    await store.getState().verifyCode("123456");
    await expect(store.getState().stepUpKey()).rejects.toBeInstanceOf(StepUpKeyLockedError);
  });
});

describe("server step-up proofs", () => {
  it("signs the server's challenge for the purpose with the session key", async () => {
    const key = sessionKey();
    const api = fakeStepUpApi();
    const server = createServerStepUp({ api, key: () => Promise.resolve(key) });
    const purpose = `cmd:${DEVICE_ID}:UNLOCK`;
    const r = await server.proof(purpose);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [challengeId, sig] = r.proof.split(".");
    const c = api.issued[0];
    expect(challengeId).toBe(c?.challengeId);
    expect(
      verifyStepUp(
        { challengeId: c?.challengeId ?? "", nonce: c?.nonce ?? "", sessionId: SESSION, purpose },
        sig ?? "",
        key.publicKey,
      ),
    ).toBe(true);
  });

  it("reports a missing key, a server without one, and network trouble", async () => {
    const none = createServerStepUp({ api: fakeStepUpApi(), key: () => Promise.resolve(null) });
    expect(await none.proof("smskey:X")).toEqual({ ok: false, error: "not_enrolled" });
    const lost = createServerStepUp({
      api: fakeStepUpApi(new ApiError("conflict", { status: 409, serverCode: "step_up_not_enrolled" })),
      key: () => Promise.resolve(sessionKey()),
    });
    expect(await lost.proof("smskey:X")).toEqual({ ok: false, error: "not_enrolled" });
    const offline = createServerStepUp({
      api: fakeStepUpApi(new ApiError("network")),
      key: () => Promise.resolve(sessionKey()),
    });
    expect(await offline.proof("smskey:X")).toEqual({ ok: false, error: "network" });
    // The phone's prompt guarding the key was cancelled: a failed confirmation, not a missing key.
    const locked = createServerStepUp({
      api: fakeStepUpApi(),
      key: () => Promise.reject(new Error("cancel")),
    });
    expect(await locked.proof("smskey:X")).toEqual({ ok: false, error: "failed" });
  });

  it("maps the server's 403 step-up answers", () => {
    expect(
      commandErrorOf(new ApiError("forbidden", { status: 403, serverCode: "step_up_required" })),
    ).toEqual({
      error: "step_up_server_required",
    });
    expect(commandErrorOf(new ApiError("forbidden", { status: 403, serverCode: "step_up_invalid" }))).toEqual(
      {
        error: "step_up_server_invalid",
      },
    );
  });
});

// --- remote store with server step-up and SMS key delivery --------------------------------------------------

function commandsApi(post?: () => Promise<CommandView>) {
  const posts: { body: CommandRequestBody; proof: string | undefined }[] = [];
  const api: CommandsApi & { posts: typeof posts } = {
    posts,
    sendCommand: (_d, body, o) => {
      posts.push({ body, proof: o?.stepUpProof });
      return post ? post() : Promise.resolve(commandView({ command: body.command, status: "succeeded" }));
    },
    getCommand: (_d, commandId) => Promise.resolve(commandView({ commandId, status: "succeeded" })),
    listCommands: () => Promise.resolve({ items: [], nextCursor: null }),
  };
  return api;
}

function grantFor(over: Partial<SmsKeyGrant> = {}): SmsKeyGrant {
  return {
    deviceId: DEVICE_ID,
    kid: KID,
    epoch: 1,
    key: base64urlEncode(hexToBytes(smsVectors.K_user_hex)),
    ctrFloor: 1_766_000_000,
    issuedAt: NOW,
    ...over,
  };
}

function smsKeyApi(status: SmsKeyStatus | Error, grant: SmsKeyGrant | Error = grantFor()) {
  const issued: string[] = [];
  const api: SmsKeyApi & { issued: string[] } = {
    issued,
    status: () => (status instanceof Error ? Promise.reject(status) : Promise.resolve(status)),
    issue: (_d, proof) => {
      issued.push(proof);
      return grant instanceof Error ? Promise.reject(grant) : Promise.resolve(grant);
    },
  };
  return api;
}

function setup(opts: {
  api?: ReturnType<typeof commandsApi>;
  smsKeys?: ReturnType<typeof smsKeyApi>;
  storedKid?: string;
  stepUpApi?: ReturnType<typeof fakeStepUpApi>;
}) {
  const clock = fakeClock(NOW);
  const api = opts.api ?? commandsApi();
  const keys = memoryKeyStore(
    opts.storedKid ? { [DEVICE_ID]: { kid: opts.storedKid, key: hexToBytes(smsVectors.K_user_hex) } } : {},
  );
  const counters = memoryCounterStore();
  const stepUp = fakeStepUp();
  const stepUpApi = opts.stepUpApi ?? fakeStepUpApi();
  const store = createRemoteStore({
    api,
    stepUp,
    signer: createSmsSigner({ keys, counters, now: clock.now }),
    keys,
    phones: memoryPhoneStore(),
    composer: { isAvailable: () => Promise.resolve(true), compose: () => Promise.resolve("sent") },
    now: clock.now,
    sleep: clock.sleep,
    random: seeded(7),
    serverStepUp: createServerStepUp({ api: stepUpApi, key: () => Promise.resolve(sessionKey()) }),
    ...(opts.smsKeys ? { smsKeys: opts.smsKeys } : {}),
    counters,
  });
  return { store, api, keys, counters, stepUp, stepUpApi, clock };
}

describe("remote store: server step-up on commands", () => {
  it("adds a proof to UNLOCK/ENGINE_* only, after the phone's own step-up", async () => {
    const s = setup({});
    await s.store.getState().open(DEVICE_ID);
    await s.store.getState().send("LOCK", { prompt: PROMPT });
    await s.store.getState().send("UNLOCK", { prompt: PROMPT });
    expect(s.stepUp.prompts).toBe(1);
    expect(s.stepUpApi.purposes).toEqual([`cmd:${DEVICE_ID}:UNLOCK`]);
    expect(s.api.posts[0]?.proof).toBeUndefined();
    expect(s.api.posts[1]?.proof).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{86}$/);
  });

  it("asks to sign in again when the session has no key (the server requires a proof)", async () => {
    const s = setup({
      stepUpApi: fakeStepUpApi(new ApiError("conflict", { status: 409, serverCode: "step_up_not_enrolled" })),
    });
    await s.store.getState().open(DEVICE_ID);
    await s.store.getState().send("ENGINE_STOP", { prompt: PROMPT });
    expect(s.api.posts).toHaveLength(0);
    expect(s.store.getState().current?.error).toBe("server_step_up_not_enrolled");
  });

  it("a retry gets a fresh proof within 60 s of the confirmation, never after", async () => {
    let fail = true;
    const api = commandsApi(() =>
      fail ? Promise.reject(new ApiError("network")) : Promise.resolve(commandView({ command: "UNLOCK" })),
    );
    const s = setup({ api });
    await s.store.getState().open(DEVICE_ID);
    await s.store.getState().send("UNLOCK", { prompt: PROMPT });
    expect(s.store.getState().current?.phase).toBe("send_failed");
    fail = false;
    await s.store.getState().retry();
    expect(s.api.posts).toHaveLength(2);
    expect(s.api.posts[1]?.proof).not.toBe(s.api.posts[0]?.proof);
    expect(s.api.posts[1]?.body.idempotencyKey).toBe(s.api.posts[0]?.body.idempotencyKey);

    fail = true;
    await s.store.getState().dismiss();
    await s.store.getState().send("UNLOCK", { prompt: PROMPT });
    s.clock.t += 61_000;
    await s.store.getState().retry();
    expect(s.store.getState().current).toMatchObject({ phase: "error", error: "step_up_required" });
    expect(s.api.posts).toHaveLength(3);
  });
});

describe("SMS key provisioning", () => {
  it("drops a stored key of another kid (new ownership period) and offers to fetch one", async () => {
    const s = setup({ storedKid: "old0kid", smsKeys: smsKeyApi({ enabled: true, kid: KID, epoch: 2 }) });
    await s.store.getState().open(DEVICE_ID);
    expect(s.store.getState().sms).toMatchObject({ configured: false, keyState: "rotated" });
    expect(await s.keys.load(DEVICE_ID)).toBeNull();
  });

  it("keeps a key of the current kid; offline keeps whatever is stored", async () => {
    const same = setup({ storedKid: KID, smsKeys: smsKeyApi({ enabled: true, kid: KID, epoch: 1 }) });
    await same.store.getState().open(DEVICE_ID);
    expect(same.store.getState().sms).toMatchObject({ configured: true, keyState: "ready" });
    const offline = setup({ storedKid: KID, smsKeys: smsKeyApi(new ApiError("network")) });
    await offline.store.getState().open(DEVICE_ID);
    expect(offline.store.getState().sms).toMatchObject({ configured: true, keyState: "ready" });
  });

  it("fetches the key after both step-ups and starts the counter at the server's floor", async () => {
    const smsKeys = smsKeyApi({ enabled: true, kid: KID, epoch: 1 });
    const s = setup({ smsKeys });
    await s.store.getState().open(DEVICE_ID);
    expect(s.store.getState().sms.keyState).toBe("missing");
    await s.store.getState().setupSmsKey(PROMPT);
    expect(s.stepUp.prompts).toBe(1);
    expect(s.stepUpApi.purposes).toEqual([smsKeyPurpose(DEVICE_ID)]);
    expect(smsKeys.issued).toHaveLength(1);
    expect(s.store.getState().sms).toMatchObject({ configured: true, keyState: "ready", error: null });
    const stored = await s.keys.load(DEVICE_ID);
    expect(stored?.kid).toBe(KID);
    expect(bytesToHex(stored?.key ?? new Uint8Array(0))).toBe(smsVectors.K_user_hex);
    expect(await s.counters.load(DEVICE_ID, KID)).toBe(1_766_000_000);
    // The key never reaches the observable state.
    expect(JSON.stringify(s.store.getState())).not.toContain(grantFor().key);
  });

  it("reports server refusals without storing anything", async () => {
    const s = setup({
      smsKeys: smsKeyApi(
        { enabled: true, kid: KID, epoch: 1 },
        new ApiError("unavailable", { status: 503, serverCode: "sms_keys_not_configured" }),
      ),
    });
    await s.store.getState().open(DEVICE_ID);
    await s.store.getState().setupSmsKey(PROMPT);
    expect(s.store.getState().sms).toMatchObject({ configured: false, error: "key_unavailable" });
    expect(await s.keys.load(DEVICE_ID)).toBeNull();

    const noKey = setup({
      smsKeys: smsKeyApi({ enabled: true, kid: KID, epoch: 1 }),
      stepUpApi: fakeStepUpApi(new ApiError("conflict", { status: 409, serverCode: "step_up_not_enrolled" })),
    });
    await noKey.store.getState().open(DEVICE_ID);
    await noKey.store.getState().setupSmsKey(PROMPT);
    expect(noKey.store.getState().sms.error).toBe("server_step_up_not_enrolled");
  });
});

describe("SMS key rules", () => {
  it("reconciles the stored kid with the server's", () => {
    const status = (enabled: boolean, kid = KID) => ({ enabled, kid, epoch: 1 });
    expect(reconcileSmsKey(null, null)).toEqual({ state: "unknown", drop: false });
    expect(reconcileSmsKey(KID, null)).toEqual({ state: "ready", drop: false });
    expect(reconcileSmsKey(null, status(true))).toEqual({ state: "missing", drop: false });
    expect(reconcileSmsKey(null, status(false))).toEqual({ state: "disabled", drop: false });
    expect(reconcileSmsKey(KID, status(true))).toEqual({ state: "ready", drop: false });
    expect(reconcileSmsKey(KID, status(false))).toEqual({ state: "ready", drop: false });
    expect(reconcileSmsKey("old", status(true))).toEqual({ state: "rotated", drop: true });
    expect(reconcileSmsKey("old", status(false))).toEqual({ state: "disabled", drop: true });
  });

  it("refuses grants for another device or with a malformed kid", () => {
    expect(credentialFromGrant("OTHER", grantFor())).toBeNull();
    expect(credentialFromGrant(DEVICE_ID, grantFor({ kid: "BAD!" }))).toBeNull();
    expect(credentialFromGrant(DEVICE_ID, grantFor())?.kid).toBe(KID);
  });

  it("never lowers a counter this phone already used", async () => {
    const keys = memoryKeyStore();
    const counters = memoryCounterStore({ [`${DEVICE_ID}.${KID}`]: 1_800_000_000 });
    expect(await applySmsKeyGrant(keys, counters, DEVICE_ID, grantFor())).toBe("ok");
    expect(await counters.load(DEVICE_ID, KID)).toBe(1_800_000_000);
    expect(await applySmsKeyGrant(keys, counters, "OTHER", grantFor())).toBe("invalid");
  });
});
