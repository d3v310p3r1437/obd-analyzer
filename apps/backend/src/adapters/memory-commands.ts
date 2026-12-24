import {
  type CommandAuditEntry,
  type CommandAuditStore,
  type CommandListQuery,
  type CommandRecord,
  type CommandStore,
  OPEN_COMMAND_STATUSES,
} from "../ports/commands.js";
import { LOCATION_KEYS } from "../commands/schema.js";

/**
 * In-memory command store and audit log for tests and local development ONLY (lost on restart).
 * Values are copied on the way in and out, as with a real database.
 */

const copy = <T>(value: T): T => structuredClone(value);
const idemKey = (userId: string, deviceId: string, key: string) => `${userId}\u0000${deviceId}\u0000${key}`;

/** Newest first: createdAt descending, then id descending. */
const newestFirst = (a: CommandRecord, b: CommandRecord) =>
  b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export class MemoryCommandStore implements CommandStore {
  private readonly commands = new Map<string, CommandRecord>();
  private readonly byIdem = new Map<string, string>();
  private readonly counters = new Map<string, number>();

  async create(record: CommandRecord): Promise<{ created: boolean; record: CommandRecord }> {
    const k = idemKey(record.userId, record.deviceId, record.idempotencyKey);
    const existingId = this.byIdem.get(k);
    const existing = existingId === undefined ? undefined : this.commands.get(existingId);
    if (existing) return { created: false, record: copy(existing) };
    if (this.commands.has(record.id)) throw new Error("duplicate command id");
    this.commands.set(record.id, copy(record));
    this.byIdem.set(k, record.id);
    return { created: true, record: copy(record) };
  }

  async get(deviceId: string, id: string): Promise<CommandRecord | null> {
    const c = this.commands.get(id);
    return c && c.deviceId === deviceId ? copy(c) : null;
  }

  async findByIdempotencyKey(userId: string, deviceId: string, key: string): Promise<CommandRecord | null> {
    const id = this.byIdem.get(idemKey(userId, deviceId, key));
    const c = id === undefined ? undefined : this.commands.get(id);
    return c ? copy(c) : null;
  }

  async compareAndSet(next: CommandRecord, expectedVersion: number): Promise<boolean> {
    const current = this.commands.get(next.id);
    if (!current || current.version !== expectedVersion) return false;
    this.commands.set(next.id, copy(next));
    return true;
  }

  async list(q: CommandListQuery): Promise<CommandRecord[]> {
    const before = q.before;
    return [...this.commands.values()]
      .filter((c) => c.deviceId === q.deviceId && c.bindingId === q.bindingId)
      .filter(
        (c) =>
          before === null ||
          c.createdAt < before.createdAt ||
          (c.createdAt === before.createdAt && c.id < before.id),
      )
      .sort(newestFirst)
      .slice(0, q.limit)
      .map(copy);
  }

  async listExpirable(now: number, limit: number): Promise<CommandRecord[]> {
    return [...this.commands.values()]
      .filter(
        (c) =>
          OPEN_COMMAND_STATUSES.includes(c.status) &&
          (c.status === "acked" ? c.resultDeadlineAt < now : c.expiresAt < now),
      )
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(copy);
  }

  async nextCounter(deviceId: string, floor: number): Promise<number> {
    const next = Math.max((this.counters.get(deviceId) ?? 0) + 1, floor);
    if (next > 0xffffffff) throw new RangeError("command counter exhausted");
    this.counters.set(deviceId, next);
    return next;
  }

  async lastCounter(deviceId: string): Promise<number> {
    return this.counters.get(deviceId) ?? 0;
  }

  async clearLocation(deviceId: string, bindingId: string): Promise<void> {
    for (const c of this.commands.values()) {
      if (c.deviceId !== deviceId || c.bindingId !== bindingId || c.result === null) continue;
      c.result = Object.fromEntries(Object.entries(c.result).filter(([key]) => !LOCATION_KEYS.includes(key)));
    }
  }

  async deleteBinding(deviceId: string, bindingId: string): Promise<void> {
    for (const [id, c] of this.commands) {
      if (c.deviceId === deviceId && c.bindingId === bindingId) {
        this.commands.delete(id);
        this.byIdem.delete(idemKey(c.userId, c.deviceId, c.idempotencyKey));
      }
    }
  }

  async deleteOlderThan(cutoff: number): Promise<number> {
    let n = 0;
    for (const [id, c] of this.commands) {
      if (c.createdAt < cutoff) {
        this.commands.delete(id);
        this.byIdem.delete(idemKey(c.userId, c.deviceId, c.idempotencyKey));
        n += 1;
      }
    }
    return n;
  }

  /** Test helper: every stored command. */
  dump(): CommandRecord[] {
    return [...this.commands.values()].map(copy);
  }
}

/** Append-only: entries can be added and read, never changed or removed. */
export class MemoryCommandAuditStore implements CommandAuditStore {
  private readonly entries: CommandAuditEntry[] = [];

  async append(entry: CommandAuditEntry): Promise<void> {
    this.entries.push(copy(entry));
  }

  async listForDevice(deviceId: string, limit: number): Promise<CommandAuditEntry[]> {
    return this.entries
      .filter((e) => e.deviceId === deviceId)
      .reverse()
      .slice(0, limit)
      .map(copy);
  }

  /** Test helper: every entry, oldest first. */
  dump(): CommandAuditEntry[] {
    return this.entries.map(copy);
  }
}
