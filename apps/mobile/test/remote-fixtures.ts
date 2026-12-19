import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CommandView } from "../src/api/schemas";
import type { DevicePhoneStore, SmsCounterStore, SmsCredential, SmsKeyStore } from "../src/remote/sms";
import type { StepUpAuthenticator, StepUpOutcome } from "../src/remote/step-up";

const vectorsDir = fileURLToPath(new URL("../../../docs/specs/test-vectors/", import.meta.url));

export interface SmsVectors {
  K_dev_hex: string;
  device_id: string;
  user_id: string;
  epoch: number;
  kid: string;
  K_user_hex: string;
  vectors: { cmd: string; ctr: number; ts: number; sms: string }[];
  key_derivation: { user_id: string; epoch: number; K_user_hex: string }[];
  reply_vectors: { cmd: string; ctr: number; status: string; data: string; sms: string }[];
  negative_reply_vectors: { name: string; sms: string; expect: string }[];
}

export const smsVectors = JSON.parse(readFileSync(`${vectorsDir}sms-v1.json`, "utf8")) as SmsVectors;

/** Repository root, for reading firmware sources in tests. */
export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

export const DEVICE_ID = "OBDA0000000001";
export const T0 = Date.UTC(2026, 11, 19, 8, 0, 0);

export function commandView(overrides: Partial<CommandView> = {}): CommandView {
  return {
    commandId: "cmd-1",
    command: "LOCK",
    status: "queued",
    reason: null,
    channel: "mqtt",
    createdAt: T0,
    updatedAt: T0,
    expiresAt: T0 + 30_000,
    result: null,
    ...overrides,
  };
}

/** A step-up authenticator that answers as scripted and counts prompts. */
export function fakeStepUp(
  availability: Awaited<ReturnType<StepUpAuthenticator["availability"]>> = "ready",
  outcome: StepUpOutcome = { ok: true },
): StepUpAuthenticator & { prompts: number } {
  const auth = {
    prompts: 0,
    availability: () => Promise.resolve(availability),
    authenticate: () => {
      auth.prompts += 1;
      return Promise.resolve(outcome);
    },
  };
  return auth;
}

export function memoryCounterStore(initial: Record<string, number> = {}): SmsCounterStore & {
  values: Map<string, number>;
} {
  const values = new Map(Object.entries(initial));
  return {
    values,
    load: (deviceId, kid) => Promise.resolve(values.get(`${deviceId}.${kid}`) ?? null),
    save: (deviceId, kid, ctr) => {
      values.set(`${deviceId}.${kid}`, ctr);
      return Promise.resolve();
    },
  };
}

export function memoryKeyStore(entries: Record<string, SmsCredential> = {}): SmsKeyStore {
  const values = new Map(Object.entries(entries));
  return {
    load: (deviceId) => Promise.resolve(values.get(deviceId) ?? null),
    save: (deviceId, credential) => {
      values.set(deviceId, credential);
      return Promise.resolve();
    },
    clear: (deviceId) => {
      values.delete(deviceId);
      return Promise.resolve();
    },
  };
}

export function memoryPhoneStore(entries: Record<string, string> = {}): DevicePhoneStore {
  const values = new Map(Object.entries(entries));
  return {
    load: (deviceId) => Promise.resolve(values.get(deviceId) ?? null),
    save: (deviceId, e164) => {
      values.set(deviceId, e164);
      return Promise.resolve();
    },
    clear: (deviceId) => {
      values.delete(deviceId);
      return Promise.resolve();
    },
  };
}

/** A controllable clock with a sleep that advances it at once. */
export function fakeClock(start = T0) {
  const clock = {
    t: start,
    now: () => clock.t,
    sleeps: [] as number[],
    sleep: (ms: number, signal: AbortSignal) => {
      clock.sleeps.push(ms);
      if (!signal.aborted) clock.t += ms;
      return Promise.resolve();
    },
  };
  return clock;
}
