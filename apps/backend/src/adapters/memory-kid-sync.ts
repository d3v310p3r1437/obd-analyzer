import type { KidSyncAuditEntry, KidSyncAuditStore, KidSyncState, KidSyncStore } from "../ports/kid-sync.js";

/** In-memory kid sync state for tests and local development ONLY (lost on restart). Values are copied. */
export class MemoryKidSyncStore implements KidSyncStore {
  private readonly states = new Map<string, KidSyncState>();

  async get(deviceId: string): Promise<KidSyncState | null> {
    const s = this.states.get(deviceId);
    return s ? structuredClone(s) : null;
  }

  async compareAndSet(next: KidSyncState, expectedRev: number | null): Promise<boolean> {
    const current = this.states.get(next.deviceId);
    if ((current?.rev ?? null) !== expectedRev) return false;
    this.states.set(next.deviceId, structuredClone(next));
    return true;
  }
}

/** Append-only in-memory audit log. */
export class MemoryKidSyncAuditStore implements KidSyncAuditStore {
  private readonly entries: KidSyncAuditEntry[] = [];

  async append(entry: KidSyncAuditEntry): Promise<void> {
    this.entries.push(structuredClone(entry));
  }

  async listForDevice(deviceId: string, limit: number): Promise<KidSyncAuditEntry[]> {
    return this.entries
      .filter((e) => e.deviceId === deviceId)
      .reverse()
      .slice(0, limit)
      .map((e) => structuredClone(e));
  }
}
