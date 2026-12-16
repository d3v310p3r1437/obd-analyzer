import type { RecordDataMap, RecordKind, StoredRecord } from "../ports/records.js";
import type { RecordRepository } from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { canonicalJson } from "../shared/json.js";

export type ConflictReason = "version_mismatch" | "already_exists" | "not_found";

export type WriteResult<K extends RecordKind> =
  | { status: "applied"; record: StoredRecord<K> }
  /** The stored record already has exactly this content (e.g. a retried push); nothing was written. */
  | { status: "unchanged"; record: StoredRecord<K> }
  | { status: "conflict"; reason: ConflictReason; current: StoredRecord<K> | null };

/**
 * Versioned writes shared by the REST endpoints and sync. Optimistic concurrency: a write names the
 * version it was based on (null = create) and is refused with the server's current record when that
 * version is no longer current. Nothing is ever overwritten silently. Deletes leave a tombstone so other
 * devices learn about them through sync.
 */
export class RecordStore {
  constructor(
    private readonly repo: RecordRepository,
    private readonly clock: Clock,
  ) {}

  get<K extends RecordKind>(userId: string, kind: K, id: string): Promise<StoredRecord<K> | null> {
    return this.repo.get(userId, kind, id);
  }

  list<K extends RecordKind>(userId: string, kind: K): Promise<StoredRecord<K>[]> {
    return this.repo.list(userId, kind);
  }

  /**
   * @param data new content, or null to delete
   * @param baseVersion version the client last saw; null when creating
   */
  async write<K extends RecordKind>(
    userId: string,
    kind: K,
    id: string,
    baseVersion: number | null,
    data: RecordDataMap[K] | null,
  ): Promise<WriteResult<K>> {
    const current = await this.repo.get(userId, kind, id);
    if (current) {
      if (sameContent(current, data)) return { status: "unchanged", record: current };
      if (baseVersion === null) return { status: "conflict", reason: "already_exists", current };
      if (baseVersion !== current.version) return { status: "conflict", reason: "version_mismatch", current };
    } else if (baseVersion !== null || data === null) {
      return { status: "conflict", reason: "not_found", current: null };
    }

    const now = this.clock.now();
    const next: StoredRecord<K> = {
      userId,
      kind,
      id,
      version: (current?.version ?? 0) + 1,
      seq: await this.repo.nextSeq(userId),
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
      deleted: data === null,
      data,
    };
    if (await this.repo.compareAndSet(next, current?.version ?? null))
      return { status: "applied", record: next };
    const latest = await this.repo.get(userId, kind, id);
    return { status: "conflict", reason: latest ? "version_mismatch" : "not_found", current: latest };
  }
}

function sameContent<K extends RecordKind>(current: StoredRecord<K>, data: RecordDataMap[K] | null): boolean {
  if (data === null) return current.deleted;
  return !current.deleted && canonicalJson(current.data) === canonicalJson(data);
}
