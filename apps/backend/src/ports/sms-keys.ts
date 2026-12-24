import type { SmsKeyVaultName } from "../config.js";

/**
 * Derives a user's SMS key K_user = HKDF-SHA256(K_dev, "OBDA-v1", "sms|<user>|<epoch>[|<gen>]")
 * (command-protocol §2; "|<gen>" only for gen ≥ 1) for one device. A KMS adapter should run the derivation inside the KMS so K_dev never leaves it;
 * only K_user comes back. SECURITY-REVIEW.
 */
export interface SmsKeyDeriver {
  readonly name: SmsKeyVaultName;
  /** False for development vaults (keys in a file): production refuses to start with them. */
  readonly productionReady: boolean;
  /** True when SMS keys can be delivered at all (false for `none`). */
  readonly enabled: boolean;
  /** K_user (32 bytes), or null when the vault holds no root key for this device. */
  deriveUserKey(deviceId: string, userId: string, epoch: number, gen: number): Promise<Uint8Array | null>;
}
