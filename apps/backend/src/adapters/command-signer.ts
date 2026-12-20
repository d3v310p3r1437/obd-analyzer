import { createPrivateKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64urlDecode, bytesToHex, concatBytes } from "@obda/core";
import {
  type CommandEnvelope,
  type CommandPayload,
  type KidTableEnvelope,
  type KidTablePayload,
  signCommand,
  signKidTable,
  verifyCommand,
  verifyKidTable,
} from "@obda/protocol";
import type { CommandSignerName } from "../config.js";
import type { CommandSigner } from "../ports/commands.js";
import { ApiError } from "../shared/errors.js";

/** COMMAND_SIGNER=none (default): no key. Every command answers 503 signer_not_configured. */
export class NoCommandSigner implements CommandSigner {
  readonly name = "none";
  /** Signs nothing, so it is safe anywhere: remote commands are simply unavailable. */
  readonly productionReady = true;
  readonly keyId = null;

  async sign(_payload: CommandPayload): Promise<CommandEnvelope> {
    throw new ApiError(503, "signer_not_configured");
  }
}

/** First 16 hex digits of SHA-256 of the uncompressed SEC1 public key (0x04 || X || Y). */
export function signerKeyId(publicKey: Uint8Array): string {
  return bytesToHex(sha256(publicKey)).slice(0, 16);
}

/** A payload that only exists to check a loaded key: signed and verified once at startup. */
const PROBE: CommandPayload = {
  cmd: "STATUS",
  cmd_id: "00000000-0000-4000-8000-000000000000",
  ctr: 1,
  device_id: "probe",
  expires_at: 1,
  issued_at: 1,
  kid: "probe",
  params: {},
  v: 1,
};

/** A kid table that only exists to check a loaded key. */
const PROBE_TABLE: KidTablePayload = {
  device_id: "probe",
  expires_at: 1,
  issued_at: 1,
  kids: [],
  table_ver: 1,
  type: "kid_table",
  v: 1,
};

/**
 * COMMAND_SIGNER=local-dev: the P-256 private key from a PEM file (PKCS#8 "PRIVATE KEY" or SEC1 "EC
 * PRIVATE KEY", unencrypted). DEVELOPMENT ONLY: the key sits in this process's memory, which SECURITY.md
 * §4 forbids for the production key (KMS/HSM). Production refuses to start with it (config.ts and
 * app.ts). The PEM is parsed by Node's own crypto (OpenSSL), the signature made by @obda/protocol
 * (CLAUDE.md rule 5); the key is never logged.
 */
export class LocalDevCommandSigner implements CommandSigner {
  readonly name = "local-dev";
  readonly productionReady = false;
  readonly keyId: string;
  /** Uncompressed SEC1 public key, to pin on development devices. */
  readonly publicKey: Uint8Array;

  private constructor(
    private readonly secretKey: Uint8Array,
    publicKey: Uint8Array,
  ) {
    this.publicKey = publicKey;
    this.keyId = signerKeyId(publicKey);
  }

  /** Throws (without any key material in the message) unless the PEM holds a usable P-256 private key. */
  static fromPem(pem: string): LocalDevCommandSigner {
    let jwk: {
      crv?: string | undefined;
      d?: string | undefined;
      x?: string | undefined;
      y?: string | undefined;
    };
    try {
      const key = createPrivateKey({ key: pem, format: "pem" });
      if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
        throw new Error("not a P-256 key");
      }
      jwk = key.export({ format: "jwk" });
    } catch {
      throw new Error("COMMAND_SIGNER_KEY_FILE: not an unencrypted P-256 (prime256v1) private key in PEM");
    }
    if (jwk.crv !== "P-256" || !jwk.d || !jwk.x || !jwk.y) {
      throw new Error("COMMAND_SIGNER_KEY_FILE: not a P-256 private key");
    }
    const secret = base64urlDecode(jwk.d);
    const x = base64urlDecode(jwk.x);
    const y = base64urlDecode(jwk.y);
    if (secret.length !== 32 || x.length !== 32 || y.length !== 32) {
      throw new Error("COMMAND_SIGNER_KEY_FILE: unexpected P-256 key size");
    }
    const signer = new LocalDevCommandSigner(secret, concatBytes(new Uint8Array([0x04]), x, y));
    signer.selfTest();
    return signer;
  }

  async sign(payload: CommandPayload): Promise<CommandEnvelope> {
    return signCommand(payload, this.secretKey);
  }

  /** Kid table sync (command-protocol §9): same key, same signature scheme. */
  async signKidTable(payload: KidTablePayload): Promise<KidTableEnvelope> {
    return signKidTable(payload, this.secretKey);
  }

  /** The key signs, and the signature verifies against the derived public key (wrong curve, bad file ...). */
  private selfTest(): void {
    const envelope = signCommand(PROBE, this.secretKey);
    const check = verifyCommand(envelope, {
      publicKey: this.publicKey,
      deviceId: PROBE.device_id,
      lastCtr: 0,
      clockTrusted: false,
      now: 0,
    });
    const table = verifyKidTable(signKidTable(PROBE_TABLE, this.secretKey), {
      publicKey: this.publicKey,
      deviceId: PROBE_TABLE.device_id,
      currentVer: 0,
      clockTrusted: false,
      now: 0,
    });
    if (!check.ok || !table.ok)
      throw new Error("COMMAND_SIGNER_KEY_FILE: the key failed its signing self-test");
  }
}

/** The signer named by the configuration (main.ts). Reading the key file is the only I/O. */
export async function createCommandSigner(
  name: CommandSignerName,
  keyFile: string | null,
): Promise<CommandSigner> {
  if (name === "none") return new NoCommandSigner();
  if (keyFile === null) throw new Error("COMMAND_SIGNER_KEY_FILE is missing");
  return LocalDevCommandSigner.fromPem(await readFile(keyFile, "utf8"));
}
