import { describe, expect, it, vi } from "vitest";
import {
  createWebAuthnStepUp,
  failureOf,
  userVerified,
  type WebAuthnDeps,
} from "../src/remote/webauthn-step-up";

function authData(flags: number): ArrayBuffer {
  const a = new Uint8Array(37);
  a[32] = flags;
  return a.buffer;
}

function named(name: string): Error {
  const e = new Error(name);
  e.name = name;
  return e;
}

function deps(over: Partial<WebAuthnDeps> = {}): WebAuthnDeps & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    credentials: {
      create: vi.fn(async () => ({
        rawId: new Uint8Array([1, 2, 3]).buffer,
        response: { getAuthenticatorData: () => authData(0x05) },
      })) as unknown as CredentialsContainer["create"],
      get: vi.fn(async () => ({
        response: { authenticatorData: authData(0x05) },
      })) as unknown as CredentialsContainer["get"],
    },
    platformAvailable: async () => true,
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
      removeItem: (k) => void store.delete(k),
    },
    random: (n) => new Uint8Array(new ArrayBuffer(n)),
    rpName: "OBD",
    ...over,
  };
}

describe("web step-up (WebAuthn)", () => {
  it("reads the user-verified flag", () => {
    expect(userVerified(authData(0x05))).toBe(true);
    expect(userVerified(authData(0x01))).toBe(false);
    expect(userVerified(new ArrayBuffer(10))).toBe(false);
  });

  it("is unavailable without WebAuthn and not enrolled without a platform authenticator", async () => {
    expect(await createWebAuthnStepUp(deps({ credentials: null })).availability()).toBe("unavailable");
    expect(await createWebAuthnStepUp(deps({ platformAvailable: async () => false })).availability()).toBe(
      "not_enrolled",
    );
    expect(await createWebAuthnStepUp(deps()).availability()).toBe("ready");
  });

  it("registers on first use, then asserts with the stored credential and user verification", async () => {
    const d = deps();
    const auth = createWebAuthnStepUp(d);
    expect(await auth.authenticate({ message: "m", cancelLabel: "c" })).toEqual({ ok: true });
    expect(d.credentials?.create).toHaveBeenCalledTimes(1);
    const created = vi.mocked(d.credentials!.create).mock.calls[0]![0]!.publicKey!;
    expect(created.authenticatorSelection).toMatchObject({
      userVerification: "required",
      authenticatorAttachment: "platform",
    });
    expect(await auth.authenticate({ message: "m", cancelLabel: "c" })).toEqual({ ok: true });
    const got = vi.mocked(d.credentials!.get).mock.calls[0]![0]!.publicKey!;
    expect(got.userVerification).toBe("required");
    expect(got.allowCredentials).toHaveLength(1);
  });

  it("refuses an assertion without user verification", async () => {
    const d = deps();
    d.store.set("obda.stepup.credential.v1", "AQID");
    d.credentials = {
      create: d.credentials!.create,
      get: vi.fn(async () => ({
        response: { authenticatorData: authData(0x01) },
      })) as unknown as CredentialsContainer["get"],
    };
    expect(await createWebAuthnStepUp(d).authenticate({ message: "m", cancelLabel: "c" })).toEqual({
      ok: false,
      reason: "failed",
    });
  });

  it("maps browser errors", async () => {
    expect(failureOf(named("NotAllowedError"))).toBe("cancelled");
    expect(failureOf(named("SecurityError"))).toBe("unavailable");
    expect(failureOf(new Error("x"))).toBe("failed");
    const d = deps();
    d.credentials = {
      create: vi.fn(async () => {
        throw named("NotAllowedError");
      }) as unknown as CredentialsContainer["create"],
      get: d.credentials!.get,
    };
    expect(await createWebAuthnStepUp(d).authenticate({ message: "m", cancelLabel: "c" })).toEqual({
      ok: false,
      reason: "cancelled",
    });
    expect(d.store.size).toBe(0);
  });
});
