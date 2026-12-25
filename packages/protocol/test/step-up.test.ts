import { p256 } from "@noble/curves/nist.js";
import { base64urlDecode, base64urlEncode, bytesToHex, hexToBytes } from "@obda/core";
import { describe, expect, it } from "vitest";
import {
  STEP_UP_DOMAIN,
  isStepUpPurpose,
  isValidStepUpPublicKey,
  signStepUp,
  stepUpAccountPurpose,
  stepUpCommandPurpose,
  stepUpMessage,
  stepUpOrgInvitePurpose,
  stepUpOrgTransferPurpose,
  stepUpPublicKey,
  stepUpSecretKeyFromSeed,
  stepUpSharePurpose,
  stepUpSmsKeyPurpose,
  stepUpSmsKeyRevokePurpose,
  stepUpUnbindPurpose,
  verifyStepUp,
  type StepUpFields,
} from "../src/index.js";

/** Order of the P-256 group (SEC 2). */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const seed = new Uint8Array(48).map((_, i) => (i * 37 + 11) & 0xff);
const sk = stepUpSecretKeyFromSeed(seed);
const pk = stepUpPublicKey(sk);

const fields: StepUpFields = {
  challengeId: "0d2b6f8a-6a0e-4c4f-9d43-1f0c2b7a9e11",
  nonce: base64urlEncode(new Uint8Array(32).fill(7)),
  sessionId: "4b1f3c1e-2a7d-4b52-8f6e-0c9d1a2b3c4d",
  purpose: stepUpCommandPurpose("OBDA0000000001", "UNLOCK"),
};

describe("step-up signatures", () => {
  it("builds the domain-separated message", () => {
    expect(new TextDecoder().decode(stepUpMessage(fields))).toBe(
      `${STEP_UP_DOMAIN}|${fields.challengeId}|${fields.nonce}|${fields.sessionId}|cmd:OBDA0000000001:UNLOCK`,
    );
  });

  it("makes an uncompressed on-curve public key", () => {
    expect(pk.length).toBe(65);
    expect(pk[0]).toBe(4);
    expect(isValidStepUpPublicKey(pk)).toBe(true);
    expect(isValidStepUpPublicKey(p256.getPublicKey(sk, true))).toBe(false);
    const offCurve = pk.slice();
    offCurve[64] = (offCurve[64] ?? 0) ^ 1;
    expect(isValidStepUpPublicKey(offCurve)).toBe(false);
    expect(isValidStepUpPublicKey(new Uint8Array(65))).toBe(false);
  });

  it("refuses a short seed", () => {
    expect(() => stepUpSecretKeyFromSeed(new Uint8Array(32))).toThrow(RangeError);
  });

  it("signs deterministically and verifies only the same fields and key", () => {
    const sig = signStepUp(fields, sk);
    expect(sig).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(signStepUp(fields, sk)).toBe(sig);
    expect(verifyStepUp(fields, sig, pk)).toBe(true);
    expect(
      verifyStepUp({ ...fields, purpose: stepUpCommandPurpose("OBDA0000000001", "LOCK") }, sig, pk),
    ).toBe(false);
    expect(
      verifyStepUp({ ...fields, purpose: stepUpCommandPurpose("OBDA0000000002", "UNLOCK") }, sig, pk),
    ).toBe(false);
    expect(verifyStepUp({ ...fields, sessionId: "other-session" }, sig, pk)).toBe(false);
    expect(verifyStepUp({ ...fields, nonce: base64urlEncode(new Uint8Array(32)) }, sig, pk)).toBe(false);
    const other = stepUpPublicKey(stepUpSecretKeyFromSeed(seed.map((b) => b ^ 0x55)));
    expect(verifyStepUp(fields, sig, other)).toBe(false);
  });

  it("produces low-S signatures and refuses the high-S twin", () => {
    const sig = base64urlDecode(signStepUp(fields, sk));
    const s = BigInt(`0x${bytesToHex(sig.slice(32))}`);
    expect(s <= P256_N / 2n).toBe(true);
    const high = (P256_N - s).toString(16).padStart(64, "0");
    const twin = new Uint8Array([...sig.slice(0, 32), ...hexToBytes(high)]);
    expect(verifyStepUp(fields, base64urlEncode(twin), pk)).toBe(false);
  });

  it("treats malformed input as invalid instead of throwing", () => {
    const sig = signStepUp(fields, sk);
    expect(verifyStepUp(fields, `${sig}A`, pk)).toBe(false);
    expect(verifyStepUp(fields, "!".repeat(86), pk)).toBe(false);
    expect(verifyStepUp({ ...fields, purpose: "cmd:a|b:UNLOCK" }, sig, pk)).toBe(false);
    expect(() => stepUpMessage({ ...fields, nonce: "short" })).toThrow(RangeError);
    expect(() => stepUpMessage({ ...fields, challengeId: "x" })).toThrow(RangeError);
  });

  it("knows every purpose, each bound to one action", () => {
    expect(isStepUpPurpose(stepUpSmsKeyPurpose("OBDA0000000001"))).toBe(true);
    expect(stepUpSharePurpose("OBDA0000000001", { kind: "invite" })).toBe("share:OBDA0000000001:invite");
    expect(stepUpSharePurpose("OBDA0000000001", { kind: "workshop" })).toBe("share:OBDA0000000001:workshop");
    const member = "0d2b6f8a-6a0e-4c4f-9d43-1f0c2b7a9e11";
    expect(stepUpSharePurpose("OBDA0000000001", { kind: "engine", memberId: member })).toBe(
      `share:OBDA0000000001:engine:${member}`,
    );
    expect(stepUpSharePurpose("OBDA0000000001", { kind: "org", orgId: member })).toBe(
      `share:OBDA0000000001:org:${member}`,
    );
    expect(stepUpOrgInvitePurpose(member)).toBe(`org:${member}:invite`);
    expect(stepUpOrgTransferPurpose(member)).toBe(`org:${member}:transfer`);
    expect(stepUpSharePurpose("OBDA0000000001", { kind: "approve", grantId: member })).toBe(
      `share:OBDA0000000001:approve:${member}`,
    );
    expect(stepUpSharePurpose("OBDA0000000001", { kind: "locate", grantId: member })).toBe(
      `share:OBDA0000000001:locate:${member}`,
    );
    expect(stepUpAccountPurpose("delete")).toBe("account:delete");
    expect(stepUpAccountPurpose("export")).toBe("account:export");
    expect(stepUpAccountPurpose("logout_all")).toBe("account:logout_all");
    expect(stepUpUnbindPurpose("OBDA0000000001")).toBe("device:unbind:OBDA0000000001");
    for (const purpose of [
      stepUpSharePurpose("OBDA0000000001", { kind: "invite" }),
      stepUpSharePurpose("OBDA0000000001", { kind: "workshop" }),
      stepUpSharePurpose("OBDA0000000001", { kind: "engine", memberId: member }),
      stepUpSharePurpose("OBDA0000000001", { kind: "org", orgId: member }),
      stepUpOrgInvitePurpose(member),
      stepUpOrgTransferPurpose(member),
      stepUpSharePurpose("OBDA0000000001", { kind: "approve", grantId: member }),
      stepUpSharePurpose("OBDA0000000001", { kind: "locate", grantId: member }),
      stepUpAccountPurpose("delete"),
      stepUpAccountPurpose("export"),
      stepUpAccountPurpose("logout_all"),
      stepUpUnbindPurpose("OBDA0000000001"),
      stepUpCommandPurpose("OBDA0000000001", "ENGINE_START"),
    ]) {
      expect(isStepUpPurpose(purpose)).toBe(true);
    }
    // The old catch-all share purpose is gone: a proof always names what is shared.
    expect(isStepUpPurpose("share:OBDA0000000001")).toBe(false);
    expect(isStepUpPurpose("share:OBDA0000000001:everything")).toBe(false);
    expect(isStepUpPurpose("share:OBDA|1:invite")).toBe(false);
    expect(isStepUpPurpose("share:OBDA:1:invite")).toBe(false);
    expect(isStepUpPurpose("account:delete_all")).toBe(false);
    expect(isStepUpPurpose(`org:${member}:everything`)).toBe(false);
    expect(isStepUpPurpose("share:OBDA0000000001:approve")).toBe(false);
    expect(isStepUpPurpose("device:unbind:OBDA|1")).toBe(false);
    expect(stepUpSmsKeyRevokePurpose("OBDA0000000001")).toBe("smskey-revoke:OBDA0000000001");
    expect(isStepUpPurpose(stepUpSmsKeyRevokePurpose("OBDA0000000001"))).toBe(true);
    expect(stepUpSmsKeyRevokePurpose("D")).not.toBe(stepUpSmsKeyPurpose("D"));
    expect(isStepUpPurpose("smskey-revoke:OBDA|1")).toBe(false);
    expect(isStepUpPurpose("smskey-other:OBDA0000000001")).toBe(false);
    expect(isStepUpPurpose("smskey:OBDA|1")).toBe(false);
    expect(isStepUpPurpose("cmd:OBDA0000000001:unlock")).toBe(false);
    expect(isStepUpPurpose("other:1")).toBe(false);
  });

  it("does not verify a proof made for another action", () => {
    const invite = { ...fields, purpose: stepUpSharePurpose("OBDA0000000001", { kind: "invite" }) };
    const sig = signStepUp(invite, sk);
    expect(verifyStepUp(invite, sig, pk)).toBe(true);
    expect(
      verifyStepUp(
        { ...fields, purpose: stepUpSharePurpose("OBDA0000000001", { kind: "workshop" }) },
        sig,
        pk,
      ),
    ).toBe(false);
    expect(verifyStepUp({ ...fields, purpose: stepUpAccountPurpose("delete") }, sig, pk)).toBe(false);
  });
});
