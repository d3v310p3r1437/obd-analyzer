import { COMMAND_CODES } from "@obda/protocol";
import { z } from "zod";
import { LOCATION_KEYS } from "../../commands/schema.js";
import {
  COMMAND_AUDIT_EVENTS,
  COMMAND_STATUSES,
  type CommandAuditEntry,
  type CommandAuditStore,
  type CommandListQuery,
  type CommandParams,
  type CommandRecord,
  type CommandResultData,
  type CommandStore,
} from "../../ports/commands.js";
import type { SqlClient } from "../../ports/sql.js";
import { fromTs, msSchema, toTs } from "./devices.js";

/**
 * PostgreSQL adapters of the command ports (DEVICE_STORE=postgres; tables from migration `003_commands`).
 * Same rules as the device adapters: bound parameters only, epoch ms in the ports and timestamptz in the
 * tables, rows checked with zod. The audit adapter only INSERTs and SELECTs; the table's trigger refuses
 * UPDATE and DELETE as well.
 */

const msOrNull = msSchema.nullable();
const flatValue = z.union([z.string(), z.number().int(), z.boolean()]);
const flatRecord = z.record(z.string(), flatValue);

/** Column order as written by INSERT/UPDATE; `ts` columns hold epoch ms, `json` columns jsonb. */
const COLUMNS: readonly { name: string; ts?: true; json?: true }[] = [
  { name: "id" },
  { name: "device_id" },
  { name: "binding_id" },
  { name: "user_id" },
  { name: "command" },
  { name: "params", json: true },
  { name: "idempotency_key" },
  { name: "status" },
  { name: "reason" },
  { name: "result", json: true },
  { name: "ctr" },
  { name: "kid" },
  { name: "signer_key_id" },
  { name: "created_at", ts: true },
  { name: "updated_at", ts: true },
  { name: "expires_at", ts: true },
  { name: "result_deadline_at", ts: true },
  { name: "acked_at", ts: true },
  { name: "completed_at", ts: true },
  { name: "version" },
];

const placeholder = (c: (typeof COLUMNS)[number], i: number) =>
  c.ts ? toTs(i + 1) : c.json ? `$${i + 1}::jsonb` : `$${i + 1}`;
const SELECT = `SELECT ${COLUMNS.map((c) => (c.ts ? fromTs(c.name) : c.name)).join(", ")} FROM device_commands`;
const INSERT = `INSERT INTO device_commands (${COLUMNS.map((c) => c.name).join(", ")})
  VALUES (${COLUMNS.map(placeholder).join(", ")})
  ON CONFLICT (user_id, device_id, idempotency_key) DO NOTHING`;
/** Identity columns never change: they are matched, not set (and so every parameter is used). */
const IDENTITY: readonly string[] = [
  "id",
  "device_id",
  "binding_id",
  "user_id",
  "command",
  "params",
  "idempotency_key",
];
const assignments = (identity: boolean) =>
  COLUMNS.map((c, i) => ({ c, i }))
    .filter(({ c }) => IDENTITY.includes(c.name) === identity)
    .map(({ c, i }) => `${c.name} = ${placeholder(c, i)}`);
const CAS = `UPDATE device_commands SET ${assignments(false).join(", ")}
  WHERE ${assignments(true).join(" AND ")} AND version = $${COLUMNS.length + 1}`;

function params(c: CommandRecord): unknown[] {
  return [
    c.id,
    c.deviceId,
    c.bindingId,
    c.userId,
    c.command,
    JSON.stringify(c.params),
    c.idempotencyKey,
    c.status,
    c.reason,
    c.result === null ? null : JSON.stringify(c.result),
    c.ctr,
    c.kid,
    c.signerKeyId,
    c.createdAt,
    c.updatedAt,
    c.expiresAt,
    c.resultDeadlineAt,
    c.ackedAt,
    c.completedAt,
    c.version,
  ];
}

const row = z.object({
  id: z.string(),
  device_id: z.string(),
  binding_id: z.string(),
  user_id: z.string(),
  command: z.enum(COMMAND_CODES),
  params: flatRecord,
  idempotency_key: z.string(),
  status: z.enum(COMMAND_STATUSES),
  reason: z.string().nullable(),
  result: flatRecord.nullable(),
  ctr: msSchema,
  kid: z.string(),
  signer_key_id: z.string(),
  created_at: msSchema,
  updated_at: msSchema,
  expires_at: msSchema,
  result_deadline_at: msSchema,
  acked_at: msOrNull,
  completed_at: msOrNull,
  version: z.number().int(),
});

function toRecord(raw: unknown): CommandRecord {
  const r = row.parse(raw);
  return {
    id: r.id,
    deviceId: r.device_id,
    bindingId: r.binding_id,
    userId: r.user_id,
    command: r.command,
    params: r.params satisfies CommandParams,
    idempotencyKey: r.idempotency_key,
    status: r.status,
    reason: r.reason,
    result: r.result satisfies CommandResultData | null,
    ctr: r.ctr,
    kid: r.kid,
    signerKeyId: r.signer_key_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
    resultDeadlineAt: r.result_deadline_at,
    ackedAt: r.acked_at,
    completedAt: r.completed_at,
    version: r.version,
  };
}

export class PgCommandStore implements CommandStore {
  constructor(private readonly db: SqlClient) {}

  async create(record: CommandRecord): Promise<{ created: boolean; record: CommandRecord }> {
    const r = await this.db.query(INSERT, params(record));
    if (r.rowCount === 1) return { created: true, record };
    const existing = await this.findByIdempotencyKey(record.userId, record.deviceId, record.idempotencyKey);
    if (existing === null) throw new Error("command insert conflicted but no command holds the key");
    return { created: false, record: existing };
  }

  async get(deviceId: string, id: string): Promise<CommandRecord | null> {
    const { rows } = await this.db.query(`${SELECT} WHERE id = $1 AND device_id = $2`, [id, deviceId]);
    return rows[0] === undefined ? null : toRecord(rows[0]);
  }

  async findByIdempotencyKey(userId: string, deviceId: string, key: string): Promise<CommandRecord | null> {
    const { rows } = await this.db.query(
      `${SELECT} WHERE user_id = $1 AND device_id = $2 AND idempotency_key = $3`,
      [userId, deviceId, key],
    );
    return rows[0] === undefined ? null : toRecord(rows[0]);
  }

  async compareAndSet(next: CommandRecord, expectedVersion: number): Promise<boolean> {
    const r = await this.db.query(CAS, [...params(next), expectedVersion]);
    return r.rowCount === 1;
  }

  async list(q: CommandListQuery): Promise<CommandRecord[]> {
    const { rows } =
      q.before === null
        ? await this.db.query(
            `${SELECT} WHERE device_id = $1 AND binding_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3`,
            [q.deviceId, q.bindingId, q.limit],
          )
        : await this.db.query(
            `${SELECT} WHERE device_id = $1 AND binding_id = $2 AND (created_at, id) < (${toTs(3)}, $4::uuid)
             ORDER BY created_at DESC, id DESC LIMIT $5`,
            [q.deviceId, q.bindingId, q.before.createdAt, q.before.id, q.limit],
          );
    return rows.map(toRecord);
  }

  async listExpirable(now: number, limit: number): Promise<CommandRecord[]> {
    const { rows } = await this.db.query(
      `${SELECT} WHERE (status IN ('queued', 'sent') AND expires_at < ${toTs(1)})
          OR (status = 'acked' AND result_deadline_at < ${toTs(1)})
        ORDER BY created_at, id LIMIT $2`,
      [now, limit],
    );
    return rows.map(toRecord);
  }

  async nextCounter(deviceId: string, floor: number): Promise<number> {
    const { rows } = await this.db.query(
      `INSERT INTO device_command_counters (device_id, last_ctr) VALUES ($1, $2)
       ON CONFLICT (device_id) DO UPDATE
         SET last_ctr = GREATEST(device_command_counters.last_ctr + 1, EXCLUDED.last_ctr)
       RETURNING last_ctr`,
      [deviceId, floor],
    );
    return z.object({ last_ctr: msSchema }).parse(rows[0]).last_ctr;
  }

  async lastCounter(deviceId: string): Promise<number> {
    const { rows } = await this.db.query(
      "SELECT last_ctr FROM device_command_counters WHERE device_id = $1",
      [deviceId],
    );
    return rows[0] === undefined ? 0 : z.object({ last_ctr: msSchema }).parse(rows[0]).last_ctr;
  }

  async clearLocation(deviceId: string, bindingId: string): Promise<void> {
    await this.db.query(
      `UPDATE device_commands SET result = result - $3::text[]
       WHERE device_id = $1 AND binding_id = $2 AND result IS NOT NULL AND result ?| $3::text[]`,
      [deviceId, bindingId, [...LOCATION_KEYS]],
    );
  }

  async deleteBinding(deviceId: string, bindingId: string): Promise<void> {
    await this.db.query("DELETE FROM device_commands WHERE device_id = $1 AND binding_id = $2", [
      deviceId,
      bindingId,
    ]);
  }

  async deleteOlderThan(cutoff: number): Promise<number> {
    const r = await this.db.query(`DELETE FROM device_commands WHERE created_at < ${toTs(1)}`, [cutoff]);
    return r.rowCount ?? 0;
  }
}

const auditRow = z.object({
  id: z.string(),
  at: msSchema,
  event: z.enum(COMMAND_AUDIT_EVENTS),
  user_id: z.string(),
  session_id: z.string().nullable(),
  device_id: z.string(),
  command_id: z.string().nullable(),
  command: z.enum(COMMAND_CODES),
  status: z.enum(COMMAND_STATUSES).nullable(),
  reason: z.string().nullable(),
  ctr: msOrNull,
  kid: z.string().nullable(),
  signer_key_id: z.string().nullable(),
  has_location: z.boolean(),
});

/** Append-only: INSERT and SELECT, nothing else. */
export class PgCommandAuditStore implements CommandAuditStore {
  constructor(private readonly db: SqlClient) {}

  async append(e: CommandAuditEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO command_audit (id, at, event, user_id, session_id, device_id, command_id, command, status,
         reason, ctr, kid, signer_key_id, has_location)
       VALUES ($1, ${toTs(2)}, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        e.id,
        e.at,
        e.event,
        e.userId,
        e.sessionId,
        e.deviceId,
        e.commandId,
        e.command,
        e.status,
        e.reason,
        e.ctr,
        e.kid,
        e.signerKeyId,
        e.hasLocation,
      ],
    );
  }

  async listForDevice(deviceId: string, limit: number): Promise<CommandAuditEntry[]> {
    const { rows } = await this.db.query(
      `SELECT id, ${fromTs("at")}, event, user_id, session_id, device_id, command_id, command, status, reason,
         ctr, kid, signer_key_id, has_location
       FROM command_audit WHERE device_id = $1 ORDER BY seq DESC LIMIT $2`,
      [deviceId, limit],
    );
    return rows.map((raw) => {
      const r = auditRow.parse(raw);
      return {
        id: r.id,
        at: r.at,
        event: r.event,
        userId: r.user_id,
        sessionId: r.session_id,
        deviceId: r.device_id,
        commandId: r.command_id,
        command: r.command,
        status: r.status,
        reason: r.reason,
        ctr: r.ctr,
        kid: r.kid,
        signerKeyId: r.signer_key_id,
        hasLocation: r.has_location,
      };
    });
  }
}

/** The command store and the audit log on one connection pool. */
export function createPgCommandStores(db: SqlClient): {
  commands: PgCommandStore;
  commandAudit: PgCommandAuditStore;
} {
  return { commands: new PgCommandStore(db), commandAudit: new PgCommandAuditStore(db) };
}
