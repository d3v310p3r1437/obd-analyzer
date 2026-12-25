import { p256 } from "@noble/curves/nist.js";
import { base64urlDecode, base64urlEncode, bytesToHex, utf8Encode } from "@obda/core";

/*
 * Server-checked step-up (proposal, docs/specs/device-provisioning.md §9, SECURITY-REVIEW).
 *
 * At sign-in the app makes a P-256 key pair for its session and sends the public key with the OTP it was
 * just texted. Before a high-risk remote command or the SMS key delivery the app asks the server for a
 * challenge bound to the session and to one purpose, confirms the user with biometrics/PIN on the phone,
 * signs the challenge with the session key and sends `<challengeId>.<signature>` with the request. The
 * server checks the signature against the key enrolled for that session and spends the challenge once.
 *
 * No crypto is written here: ECDSA P-256 / SHA-256 from @noble/curves (CLAUDE.md rule 5), deterministic
 * (RFC 6979) and low-S, the same settings as the MQTT command signature.
 */

export const STEP_UP_DOMAIN = "OBDA-STEPUP-v1";

/** Uncompressed SEC1 public key: 0x04 || X || Y. */
export const STEP_UP_PUBLIC_KEY_BYTES = 65;
const SIG_BYTES = 64;

const CHALLENGE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** 32 random bytes in base64url without padding. */
const NONCE_RE = /^[A-Za-z0-9_-]{43}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Device, organization and member ids inside a purpose: never the `|` or `:` separators. */
const ID = "[A-Za-z0-9_-]{1,64}";
/**
 * Every purpose the server accepts. Each names one action on one thing, so a proof for one cannot be used for
 * another (SECURITY-REVIEW):
 * - `cmd:<device>:<COMMAND>`, `smskey:<device>`: remote commands and the SMS key,
 * - `smskey-revoke:<device>`: "this phone was lost", revoking the caller's SMS key,
 * - `share:<device>:invite|workshop`, `share:<device>:engine:<member>`, `share:<device>:org:<org>`: handing out
 *   the car (family invite, workshop code, a fleet member's engine right, putting the car in a fleet),
 * - `share:<device>:approve:<grant>`: approving who joined through an engine-enabled family invite,
 * - `share:<device>:locate:<grant>`: letting one family share see the car's position,
 * - `org:<org>:invite`, `org:<org>:transfer`: a fleet member invite, handing the organization to an admin,
 * - `account:delete|export|logout_all`, `device:unbind:<device>`: destructive account actions.
 */
const PURPOSE_RE = new RegExp(
  `^(cmd:${ID}:[A-Z_]{1,32}|smskey:${ID}|smskey-revoke:${ID}|` +
    `share:${ID}:(invite|workshop|engine:${ID}|org:${ID}|approve:${ID}|locate:${ID})|` +
    `org:${ID}:(invite|transfer)|account:(delete|export|logout_all)|device:unbind:${ID})$`,
);

export interface StepUpFields {
  challengeId: string;
  nonce: string;
  sessionId: string;
  purpose: string;
}

/** Purpose of a step-up for one remote command on one device. */
export function stepUpCommandPurpose(deviceId: string, command: string): string {
  return `cmd:${deviceId}:${command}`;
}

/** Purpose of a step-up for fetching the SMS key (K_user) of one device. */
export function stepUpSmsKeyPurpose(deviceId: string): string {
  return `smskey:${deviceId}`;
}

/** What a share step-up is for: each needs its own proof. */
export type StepUpShareAction =
  | { kind: "invite" }
  | { kind: "workshop" }
  | { kind: "engine"; memberId: string }
  | { kind: "org"; orgId: string }
  /** Approving the person who accepted an engine-enabled invite (their share starts only then). */
  | { kind: "approve"; grantId: string }
  /** Turning on "may see the car's position" for one share. */
  | { kind: "locate"; grantId: string };

/**
 * Purpose of a step-up for "this phone was lost": revoking the caller's SMS key (K_user, kid) on one device
 * (command-protocol §2 `gen`). A different purpose from the fetch, so a proof made for one is never the other.
 */
export function stepUpSmsKeyRevokePurpose(deviceId: string): string {
  return `smskey-revoke:${deviceId}`;
}

/**
 * Purpose of a step-up for sharing one device (docs/specs/access-control.md): a stolen session alone must not
 * be able to hand out the car, and a proof for one kind of share cannot be used for another.
 */
export function stepUpSharePurpose(deviceId: string, action: StepUpShareAction): string {
  switch (action.kind) {
    case "invite":
    case "workshop":
      return `share:${deviceId}:${action.kind}`;
    case "engine":
      return `share:${deviceId}:engine:${action.memberId}`;
    case "org":
      return `share:${deviceId}:org:${action.orgId}`;
    case "approve":
    case "locate":
      return `share:${deviceId}:${action.kind}:${action.grantId}`;
  }
}

/** Purpose of a step-up for inviting a member to an organization (fleet or workshop). */
export function stepUpOrgInvitePurpose(orgId: string): string {
  return `org:${orgId}:invite`;
}

/** Purpose of a step-up for handing an organization's ownership to one of its admins. */
export function stepUpOrgTransferPurpose(orgId: string): string {
  return `org:${orgId}:transfer`;
}

/** Destructive account actions that need a step-up. */
export type StepUpAccountAction = "delete" | "export" | "logout_all";

export function stepUpAccountPurpose(action: StepUpAccountAction): string {
  return `account:${action}`;
}

/** Purpose of a step-up for unbinding one telematics device from the account. */
export function stepUpUnbindPurpose(deviceId: string): string {
  return `device:unbind:${deviceId}`;
}

export function isStepUpPurpose(purpose: string): boolean {
  return PURPOSE_RE.test(purpose);
}

/** The signed bytes: `OBDA-STEPUP-v1|<challengeId>|<nonce>|<sessionId>|<purpose>`. Throws on bad fields. */
export function stepUpMessage(f: StepUpFields): Uint8Array {
  if (!CHALLENGE_ID_RE.test(f.challengeId)) throw new RangeError("invalid challengeId");
  if (!NONCE_RE.test(f.nonce)) throw new RangeError("invalid nonce");
  if (!SESSION_ID_RE.test(f.sessionId)) throw new RangeError("invalid sessionId");
  if (!PURPOSE_RE.test(f.purpose)) throw new RangeError("invalid purpose");
  return utf8Encode([STEP_UP_DOMAIN, f.challengeId, f.nonce, f.sessionId, f.purpose].join("|"));
}

/**
 * A new session secret key (32 bytes) from `seed`: at least 48 bytes from a CSPRNG, reduced into the
 * curve order without bias (FIPS 186-5 A.2.1 via @noble/curves). Never pass a non-cryptographic source.
 */
export function stepUpSecretKeyFromSeed(seed: Uint8Array): Uint8Array {
  if (seed.length < 48) throw new RangeError("seed must be at least 48 bytes");
  return p256.utils.randomSecretKey(seed);
}

/** Uncompressed public key (65 bytes) of a session secret key. */
export function stepUpPublicKey(secretKey: Uint8Array): Uint8Array {
  return p256.getPublicKey(secretKey, false);
}

/** True for a 65-byte uncompressed SEC1 key that is a point on P-256. */
export function isValidStepUpPublicKey(publicKey: Uint8Array): boolean {
  if (publicKey.length !== STEP_UP_PUBLIC_KEY_BYTES || publicKey[0] !== 0x04) return false;
  try {
    p256.Point.fromHex(bytesToHex(publicKey)).assertValidity();
    return true;
  } catch {
    return false;
  }
}

/** App side: signature over the challenge, `r || s` (64 bytes, low-S) in base64url (86 characters). */
export function signStepUp(fields: StepUpFields, secretKey: Uint8Array): string {
  const sig = p256.sign(stepUpMessage(fields), secretKey, {
    prehash: true,
    lowS: true,
    extraEntropy: false,
    format: "compact",
  });
  return base64urlEncode(sig);
}

/** Server side: strict check (low-S, uncompressed on-curve key). Malformed input is simply invalid. */
export function verifyStepUp(fields: StepUpFields, signature: string, publicKey: Uint8Array): boolean {
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  if (!isValidStepUpPublicKey(publicKey)) return false;
  try {
    const sig = base64urlDecode(signature);
    if (sig.length !== SIG_BYTES) return false;
    return p256.verify(sig, stepUpMessage(fields), publicKey, {
      prehash: true,
      lowS: true,
      format: "compact",
    });
  } catch {
    return false;
  }
}
