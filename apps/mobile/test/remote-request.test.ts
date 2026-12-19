import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api/http";
import {
  IDEMPOTENCY_KEY_RE,
  buildCommandRequest,
  commandErrorOf,
  defaultRandomBytes,
  isRetryable,
  newIdempotencyKey,
} from "../src/remote/request";
import {
  STEP_UP_MAX_AGE_MS,
  commandPurpose,
  consumeStepUp,
  requireStepUp,
  smsPurpose,
  stepUpFailureOf,
} from "../src/remote/step-up";
import { DEVICE_ID, T0, fakeStepUp } from "./remote-fixtures";

const KEY = "k".repeat(24);
const PROMPT = { message: "confirm", cancelLabel: "cancel" };

async function proofFor(command: string, at = T0) {
  const gate = await requireStepUp(fakeStepUp(), commandPurpose(DEVICE_ID, command), PROMPT, () => at);
  if (!gate.ok) throw new Error("step-up failed");
  return gate.proof;
}

describe("idempotency key", () => {
  it("has the contract's format and differs per tap", () => {
    const a = newIdempotencyKey();
    const b = newIdempotencyKey();
    expect(a).toMatch(IDEMPOTENCY_KEY_RE);
    expect(a).toHaveLength(24);
    expect(a).not.toBe(b);
  });

  it("maps every byte into the base64url alphabet", () => {
    expect(newIdempotencyKey((n) => new Uint8Array(n).fill(255))).toBe("_".repeat(24));
    expect(newIdempotencyKey((n) => new Uint8Array(n))).toBe("A".repeat(24));
  });

  it("falls back when the platform has no CSPRNG", () => {
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
    try {
      expect(defaultRandomBytes(24)).toHaveLength(24);
      expect(newIdempotencyKey()).toMatch(IDEMPOTENCY_KEY_RE);
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: original, configurable: true });
    }
  });
});

describe("step-up gate", () => {
  it("issues a proof only after a successful confirmation", async () => {
    const auth = fakeStepUp();
    const gate = await requireStepUp(auth, "p", PROMPT, () => T0);
    expect(gate.ok).toBe(true);
    expect(auth.prompts).toBe(1);
  });

  it("refuses without prompting when nothing is enrolled or the API is missing", async () => {
    const none = fakeStepUp("not_enrolled");
    expect(await requireStepUp(none, "p", PROMPT)).toEqual({ ok: false, reason: "not_enrolled" });
    expect(none.prompts).toBe(0);
    const broken = fakeStepUp("unavailable");
    expect(await requireStepUp(broken, "p", PROMPT)).toEqual({ ok: false, reason: "unavailable" });
    const throwing = {
      availability: () => Promise.reject(new Error("native module missing")),
      authenticate: () => Promise.resolve({ ok: true as const }),
    };
    expect(await requireStepUp(throwing, "p", PROMPT)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("passes on cancel, failure and lockout", async () => {
    for (const reason of ["cancelled", "failed", "lockout"] as const) {
      expect(await requireStepUp(fakeStepUp("ready", { ok: false, reason }), "p", PROMPT)).toEqual({
        ok: false,
        reason,
      });
    }
  });

  it("uses a proof once, for its own purpose, while fresh", async () => {
    const proof = await proofFor("UNLOCK");
    const purpose = commandPurpose(DEVICE_ID, "UNLOCK");
    expect(consumeStepUp(proof, smsPurpose(DEVICE_ID, "UNLOCK"), T0)).toBe(false);
    expect(consumeStepUp(proof, purpose, T0 + STEP_UP_MAX_AGE_MS + 1)).toBe(false);
    expect(consumeStepUp(proof, purpose, T0 + 1000)).toBe(true);
    expect(consumeStepUp(proof, purpose, T0 + 1000)).toBe(false);
  });

  it("does not accept a look-alike object as a proof", () => {
    const fake = { at: T0, purpose: commandPurpose(DEVICE_ID, "UNLOCK") };
    expect(consumeStepUp(fake, fake.purpose, T0)).toBe(false);
    expect(consumeStepUp(null, fake.purpose, T0)).toBe(false);
  });

  it("maps expo-local-authentication errors", () => {
    expect(stepUpFailureOf("user_cancel")).toBe("cancelled");
    expect(stepUpFailureOf("system_cancel")).toBe("cancelled");
    expect(stepUpFailureOf("passcode_not_set")).toBe("not_enrolled");
    expect(stepUpFailureOf("not_enrolled")).toBe("not_enrolled");
    expect(stepUpFailureOf("lockout")).toBe("lockout");
    expect(stepUpFailureOf("not_available")).toBe("unavailable");
    expect(stepUpFailureOf("authentication_failed")).toBe("failed");
    expect(stepUpFailureOf("something_new")).toBe("failed");
  });
});

describe("buildCommandRequest", () => {
  it("builds low-risk commands without confirm or params", () => {
    expect(buildCommandRequest({ deviceId: DEVICE_ID, command: "LOCK", idempotencyKey: KEY }, T0)).toEqual({
      ok: true,
      body: { command: "LOCK", idempotencyKey: KEY },
    });
  });

  it("sets confirm: true only with a fresh step-up proof", async () => {
    expect(buildCommandRequest({ deviceId: DEVICE_ID, command: "UNLOCK", idempotencyKey: KEY }, T0)).toEqual({
      ok: false,
      error: "step_up_required",
    });
    const proof = await proofFor("UNLOCK");
    expect(
      buildCommandRequest({ deviceId: DEVICE_ID, command: "UNLOCK", stepUp: proof, idempotencyKey: KEY }, T0),
    ).toEqual({ ok: true, body: { command: "UNLOCK", confirm: true, idempotencyKey: KEY } });
    // The same proof cannot confirm a second request.
    expect(
      buildCommandRequest({ deviceId: DEVICE_ID, command: "UNLOCK", stepUp: proof, idempotencyKey: KEY }, T0),
    ).toEqual({ ok: false, error: "step_up_required" });
  });

  it("does not accept a proof made for another command or device", async () => {
    const proof = await proofFor("ENGINE_STOP");
    expect(
      buildCommandRequest({ deviceId: DEVICE_ID, command: "UNLOCK", stepUp: proof, idempotencyKey: KEY }, T0),
    ).toEqual({ ok: false, error: "step_up_required" });
    const other = await proofFor("UNLOCK");
    expect(
      buildCommandRequest(
        { deviceId: "OBDA0000000002", command: "UNLOCK", stepUp: other, idempotencyKey: KEY },
        T0,
      ),
    ).toEqual({ ok: false, error: "step_up_required" });
  });

  it("requires the garage acknowledgement for ENGINE_START and sends it as params.garage_ack", async () => {
    const proof = await proofFor("ENGINE_START");
    expect(
      buildCommandRequest(
        { deviceId: DEVICE_ID, command: "ENGINE_START", stepUp: proof, idempotencyKey: KEY },
        T0,
      ),
    ).toEqual({ ok: false, error: "garage_ack_required" });
    expect(
      buildCommandRequest(
        { deviceId: DEVICE_ID, command: "ENGINE_START", garageAck: true, stepUp: proof, idempotencyKey: KEY },
        T0,
      ),
    ).toEqual({
      ok: true,
      body: { command: "ENGINE_START", params: { garage_ack: true }, confirm: true, idempotencyKey: KEY },
    });
  });

  it("refuses a malformed idempotency key", () => {
    for (const key of ["short", "x".repeat(65), "a b".repeat(8)]) {
      expect(buildCommandRequest({ deviceId: DEVICE_ID, command: "LOCK", idempotencyKey: key }, T0)).toEqual({
        ok: false,
        error: "invalid_key",
      });
    }
  });
});

describe("commandErrorOf", () => {
  it("maps the contract's errors", () => {
    const cases: [ApiError, string][] = [
      [new ApiError("bad_request", { status: 400, serverCode: "confirm_required" }), "confirm_required"],
      [new ApiError("bad_request", { status: 400, serverCode: "invalid_command" }), "invalid_command"],
      [new ApiError("bad_request", { status: 400, serverCode: "command_unsupported" }), "unsupported"],
      [new ApiError("not_found", { status: 404 }), "not_found"],
      [new ApiError("conflict", { status: 409, serverCode: "device_inactive" }), "device_inactive"],
      [
        new ApiError("unavailable", { status: 503, serverCode: "signer_not_configured" }),
        "service_unavailable",
      ],
      [
        new ApiError("unavailable", { status: 503, serverCode: "transport_not_configured" }),
        "service_unavailable",
      ],
      [new ApiError("timeout"), "network"],
      [new ApiError("unauthorized", { status: 401 }), "no_session"],
      [new ApiError("server", { status: 500 }), "failed"],
    ];
    for (const [err, code] of cases) expect(commandErrorOf(err).error, err.message).toBe(code);
    expect(commandErrorOf(new Error("x"))).toEqual({ error: "failed" });
  });

  it("keeps Retry-After of a 429", () => {
    expect(commandErrorOf(new ApiError("rate_limited", { status: 429, retryAfterSeconds: 30 }))).toEqual({
      error: "rate_limited",
      retryAfterSeconds: 30,
    });
  });

  it("allows a retry only after network-type failures", () => {
    expect(isRetryable("network")).toBe(true);
    expect(isRetryable("rate_limited")).toBe(true);
    expect(isRetryable("service_unavailable")).toBe(true);
    expect(isRetryable("confirm_required")).toBe(false);
    expect(isRetryable("device_inactive")).toBe(false);
  });
});
