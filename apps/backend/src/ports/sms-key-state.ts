/**
 * Per (device, key subject) SMS key state (command-protocol §2 `gen`, §9.2 `ctr_floor`; SECURITY-REVIEW).
 * `subject` is the kid's user id on the device: the owner's user id or a share's key subject.
 *
 * - `gen`: the key generation in K_user's HKDF info and in the kid. Bumped by "this phone was lost"; never
 *   lowered and never reset (not on unbind either), so a kid or key is never made again.
 * - `ctrFloor`: the highest SMS counter floor the server handed out with a key of this generation (the
 *   grant's `ctrFloor`, server unix seconds). The kid table carries it to the device as `ctr_floor`.
 *
 * Adapters: in memory (src/adapters/memory-sms-key-state.ts) and PostgreSQL
 * (src/adapters/postgres/sms-key-state.ts, migration `010_sms_key_state`).
 */
export interface SmsKeyState {
  deviceId: string;
  subject: string;
  gen: number;
  /** 0 = no key of this generation was handed out. */
  ctrFloor: number;
  updatedAt: number;
}

export interface SmsKeyStateStore {
  get(deviceId: string, subject: string): Promise<SmsKeyState | null>;
  /** Every subject of the device that has a state. */
  listForDevice(deviceId: string): Promise<SmsKeyState[]>;
  /** gen + 1 (a missing state counts as gen 0) and ctrFloor 0, atomically. Returns the new state. */
  bumpGen(deviceId: string, subject: string, at: number): Promise<SmsKeyState>;
  /**
   * ctrFloor = max(ctrFloor, floor) while the stored gen is still `gen` (a missing state counts as gen 0).
   * False when the generation moved on meanwhile (the key handed out is already revoked).
   */
  noteGrant(deviceId: string, subject: string, gen: number, floor: number, at: number): Promise<boolean>;
}

/** The subject's generation (0 without a store or a state). */
export async function keyGen(
  store: Pick<SmsKeyStateStore, "get"> | undefined,
  deviceId: string,
  subject: string,
): Promise<number> {
  if (store === undefined) return 0;
  return (await store.get(deviceId, subject))?.gen ?? 0;
}
