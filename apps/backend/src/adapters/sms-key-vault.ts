import { readFile } from "node:fs/promises";
import { hexToBytes } from "@obda/core";
import { deriveUserKey } from "@obda/protocol";
import { z } from "zod";
import type { SmsKeyPolicy } from "../config.js";
import type { SmsKeyDeriver } from "../ports/sms-keys.js";

/** SMS_KEY_VAULT=none (default): no root keys; the SMS key endpoint answers 503 sms_keys_not_configured. */
export class NoSmsKeyDeriver implements SmsKeyDeriver {
  readonly name = "none";
  /** Delivers nothing, so it is safe anywhere. */
  readonly productionReady = true;
  readonly enabled = false;

  async deriveUserKey(): Promise<Uint8Array | null> {
    return null;
  }
}

const devFileSchema = z.record(
  z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  z.string().regex(/^[0-9a-f]{64}$/, "64 lower-case hex digits"),
);

/**
 * SMS_KEY_VAULT=local-dev: device root keys K_dev from a JSON file `{ "<device id>": "<64 hex>" }` (the
 * keys a development device was flashed with). DEVELOPMENT ONLY: SECURITY.md §4 puts K_dev in a KMS on the
 * server side; production refuses to start with this adapter (config.ts and app.ts). Keys are never
 * logged; error messages name the variable only.
 */
export class LocalDevSmsKeyDeriver implements SmsKeyDeriver {
  readonly name = "local-dev";
  readonly productionReady = false;
  readonly enabled = true;

  private constructor(private readonly roots: ReadonlyMap<string, Uint8Array>) {}

  static fromJson(text: string): LocalDevSmsKeyDeriver {
    let parsed: z.infer<typeof devFileSchema>;
    try {
      parsed = devFileSchema.parse(JSON.parse(text));
    } catch {
      throw new Error('SMS_KEY_DEV_FILE: expected JSON { "<device id>": "<64 hex digits>" }');
    }
    return new LocalDevSmsKeyDeriver(
      new Map(Object.entries(parsed).map(([id, hex]) => [id, hexToBytes(hex)])),
    );
  }

  async deriveUserKey(
    deviceId: string,
    userId: string,
    epoch: number,
    gen: number,
  ): Promise<Uint8Array | null> {
    const root = this.roots.get(deviceId);
    return root ? deriveUserKey(root, userId, epoch, gen) : null;
  }
}

/** The vault named by the configuration (main.ts). Reading the dev file is the only I/O. */
export async function createSmsKeyDeriver(policy: SmsKeyPolicy): Promise<SmsKeyDeriver> {
  if (policy.vault === "none") return new NoSmsKeyDeriver();
  if (policy.devFile === null) throw new Error("SMS_KEY_DEV_FILE is missing");
  return LocalDevSmsKeyDeriver.fromJson(await readFile(policy.devFile, "utf8"));
}
