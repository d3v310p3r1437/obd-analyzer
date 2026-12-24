import type { SmsKeyState, SmsKeyStateStore } from "../ports/sms-key-state.js";

const U32_MAX = 0xffff_ffff;

/** In-memory SMS key state for tests and local development ONLY (lost on restart). Values are copied. */
export class MemorySmsKeyStateStore implements SmsKeyStateStore {
  private readonly states = new Map<string, SmsKeyState>();

  private static key(deviceId: string, subject: string): string {
    return `${deviceId}|${subject}`;
  }

  async get(deviceId: string, subject: string): Promise<SmsKeyState | null> {
    const s = this.states.get(MemorySmsKeyStateStore.key(deviceId, subject));
    return s ? { ...s } : null;
  }

  async listForDevice(deviceId: string): Promise<SmsKeyState[]> {
    return [...this.states.values()].filter((s) => s.deviceId === deviceId).map((s) => ({ ...s }));
  }

  async bumpGen(deviceId: string, subject: string, at: number): Promise<SmsKeyState> {
    const key = MemorySmsKeyStateStore.key(deviceId, subject);
    const gen = (this.states.get(key)?.gen ?? 0) + 1;
    if (gen > U32_MAX) throw new RangeError("SMS key generation exhausted");
    const next: SmsKeyState = { deviceId, subject, gen, ctrFloor: 0, updatedAt: at };
    this.states.set(key, next);
    return { ...next };
  }

  async noteGrant(
    deviceId: string,
    subject: string,
    gen: number,
    floor: number,
    at: number,
  ): Promise<boolean> {
    const key = MemorySmsKeyStateStore.key(deviceId, subject);
    const current = this.states.get(key) ?? { deviceId, subject, gen: 0, ctrFloor: 0, updatedAt: at };
    if (current.gen !== gen) return false;
    this.states.set(key, { ...current, ctrFloor: Math.max(current.ctrFloor, floor), updatedAt: at });
    return true;
  }
}
