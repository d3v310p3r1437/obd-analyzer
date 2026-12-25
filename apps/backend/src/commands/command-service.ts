import { utf8Decode, utf8Encode } from "@obda/core";
import { type CommandCode, type CommandEnvelope, type CommandPayload, canonicalJson } from "@obda/protocol";
import type { AuthContext } from "../auth/session-service.js";
import type { CommandPolicy, RateRule } from "../config.js";
import { deviceIdSchema } from "../devices/claim-code.js";
import type {
  CommandAuditEntry,
  CommandAuditEvent,
  CommandAuditStore,
  CommandParams,
  CommandRecord,
  CommandResultData,
  CommandSigner,
  CommandStatus,
  CommandStore,
} from "../ports/commands.js";
import type { DeviceBinding, DeviceRecord, DeviceRepository } from "../ports/devices.js";
import type { MqttTransport } from "../ports/mqtt.js";
import type { RateLimiter } from "../ports/repositories.js";
import { type SmsKeyStateStore, keyGen } from "../ports/sms-key-state.js";
import type { Clock } from "../shared/clock.js";
import { type ServerKeys, randomUuid } from "../shared/crypto.js";
import { ApiError, badRequest, conflict, notFound, tooManyRequests } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import {
  COMMAND_CLASS,
  CONFIRM_REQUIRED,
  type CommandListInput,
  type CreateCommandInput,
  LOCATION_KEYS,
  type ResultStatus,
  commandAckSchema,
  commandIdSchema,
  commandResultSchema,
  parseCommand,
  parseResultData,
  userKid,
} from "./schema.js";
import type { KidSyncHooks } from "./kid-sync-service.js";
import { type AccessResolver, type EffectiveAccess, accessAllowsCommand } from "../access/access-service.js";

/** What the API returns for one command (COMMAND-API contract). Times are ISO 8601 strings. */
export interface CommandView {
  commandId: string;
  command: CommandCode;
  status: CommandStatus;
  /** Device reject/deny reason or our own (`NO_ACK`, `NO_RESULT`, `PUBLISH_FAILED`). */
  reason?: string;
  channel: "mqtt";
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  /** Device result data; location keys only while the device has location consent. */
  result?: CommandResultData;
}

export interface CommandPage {
  items: CommandView[];
  nextCursor: string | null;
}

/** What happened to one device reply; the MQTT bridge counts these, nothing is logged per message. */
export type CommandReplyOutcome =
  | "acked"
  | "completed"
  | "duplicate"
  | "late_ack"
  | "unknown_command"
  | "mismatch"
  | "rate_limited"
  | "too_large"
  | "malformed"
  | "schema";

/** Entry point for device replies (MQTT bridge). `deviceId` comes from the topic, never from the payload. */
export interface CommandReplyIngest {
  ingestAck(deviceId: string, payload: Uint8Array): Promise<CommandReplyOutcome>;
  ingestResult(deviceId: string, payload: Uint8Array): Promise<CommandReplyOutcome>;
}

export interface CommandServiceDeps {
  commands: CommandStore;
  audit: CommandAuditStore;
  devices: DeviceRepository;
  signer: CommandSigner;
  /** Null with MQTT_BRIDGE=none: every command answers 503 transport_not_configured. */
  transport: MqttTransport | null;
  limiter: RateLimiter;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: CommandPolicy;
  /** Kid table sync (KID_SYNC=on): told when a device answers UNKNOWN_KID, so it gets its table again. */
  kidSync?: Pick<KidSyncHooks, "unknownKid">;
  /** Who may use a device besides its owner (shares). Without it only the owner may. */
  access?: Pick<AccessResolver, "resolve">;
  /** Key generations (a lost phone's kid is replaced): generation 0 for everyone when absent. */
  smsKeys?: Pick<SmsKeyStateStore, "get">;
}

const DEFAULT_PAGE = 20;
const CAS_RETRIES = 3;
const EXPIRY_PAGE = 100;
const EXPIRY_MAX_PAGES = 10;
/** Firmware OBDA_MQTT_MAX_LEN: a longer envelope would be refused by the device. */
const MAX_ENVELOPE_BYTES = 1024;
const MAX_REPLY_BYTES = 2048;
const MINUTE = 60_000;

/** Device result status → command status (the same statuses as the SMS reply, command-protocol §3). */
const RESULT_TO_STATUS: Record<ResultStatus, CommandStatus> = {
  OK: "succeeded",
  DENIED: "rejected",
  PRECOND: "rejected",
  UNSUPPORTED: "rejected",
  BUSY: "rejected",
  ERROR: "failed",
};

const FINAL: ReadonlySet<CommandStatus> = new Set(["succeeded", "rejected", "failed"]);

/**
 * What one non-owner (a share, a fleet member) may use of a device limit, in their own (device, user) bucket:
 * a third of every limit of 2 or more (at least one slot) stays the owner's. A limit of 1 is a spacing rule
 * (1 per second, per 2 s, per minute) and stays shared.
 */
export function nonOwnerLimit(limit: number): number {
  return limit >= 2 ? limit - Math.max(1, Math.floor(limit / 3)) : limit;
}

/** What all non-owners together may use of a device limit: the owner always keeps at least one slot. */
export function nonOwnersLimit(limit: number): number {
  return limit >= 2 ? limit - 1 : limit;
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Remote commands over MQTT (P4-01). The server signs each whitelisted command (ECDSA P-256 through the
 * `CommandSigner` port, payload per command-protocol §4) with a fresh `cmd_id`, a strictly increasing
 * per-device counter and a short expiry, publishes it to `v1/dev/{device_id}/cmd` and follows the device's
 * ack and result. The device re-checks everything (signature, counter, expiry, interlocks, its own limits);
 * this service is the first line: ownership or share and its role, confirmation, rate limits, audit.
 *
 * Every call is scoped to the caller: a device they neither own nor have a share of, or a command they did
 * not send, is a 404.
 */
export class CommandService implements CommandReplyIngest {
  constructor(private readonly deps: CommandServiceDeps) {}

  /** The signer's key id, or null when commands are unavailable (for logs). */
  get signerKeyId(): string | null {
    return this.deps.signer.keyId;
  }

  async create(auth: AuthContext, rawDeviceId: string, input: CreateCommandInput): Promise<CommandView> {
    const { commands, signer, transport, clock, logger, policy } = this.deps;
    const parsed = parseCommand(input.command, input.params);
    if (parsed === null) throw badRequest("invalid_command");
    const { device, binding, access } = await this.owned(auth.userId, rawDeviceId);
    const denied = async (error: ApiError): Promise<never> => {
      await this.auditDenied(auth, device.id, parsed.command, error.code);
      throw error;
    };

    // The owner's per-share position switch (SECURITY-REVIEW area 4): off by default for viewers and guests.
    if (parsed.command === "LOCATE" && !access.locationAllowed) {
      return denied(new ApiError(403, "location_not_allowed"));
    }
    // The role matrix (docs/specs/access-control.md): a viewer may not unlock, only the owner and drivers
    // the owner chose may start the engine. The device checks the key's role again.
    if (!accessAllowsCommand(access, parsed.command)) return denied(new ApiError(403, "role_not_allowed"));
    // A fleet member whose key did not fit in the car's kid table: the device would refuse an unknown key.
    if (access.noKeySlot === true) return denied(conflict("no_key_slot"));
    if (device.status !== "active") return denied(conflict("device_inactive"));
    if (CONFIRM_REQUIRED.has(parsed.command) && input.confirm !== true) {
      return denied(badRequest("confirm_required"));
    }

    // A retried request (same key) answers with the command it created, without signing a second one.
    const existing = await commands.findByIdempotencyKey(auth.userId, device.id, input.idempotencyKey);
    if (existing) return this.replay(existing, parsed, seesLocation(binding, access));

    const signerKeyId = signer.keyId;
    if (signerKeyId === null) return denied(new ApiError(503, "signer_not_configured"));
    if (transport === null) return denied(new ApiError(503, "transport_not_configured"));
    const retryAfterMs = await this.checkRateLimits(
      auth.userId,
      device.id,
      parsed.command,
      binding.userId === auth.userId,
    );
    if (retryAfterMs !== null) return denied(tooManyRequests(retryAfterMs / 1000));

    const now = clock.now();
    const nowS = Math.floor(now / 1000);
    const ctr = await commands.nextCounter(device.id, nowS);
    const ttlS = Math.max(1, Math.floor(policy.ttlMs / 1000));
    const payload: CommandPayload = {
      cmd: parsed.command,
      cmd_id: randomUuid(),
      ctr,
      device_id: device.id,
      expires_at: nowS + ttlS,
      issued_at: nowS,
      kid: userKid(
        this.deps.keys,
        device.id,
        access.keySubject,
        device.keyEpoch,
        await keyGen(this.deps.smsKeys, device.id, access.keySubject),
      ),
      params: parsed.params,
      v: 1,
    };
    let envelope: CommandEnvelope;
    try {
      envelope = await signer.sign(payload);
    } catch (err) {
      if (err instanceof ApiError) return denied(err);
      // A KMS that is down or refuses: nothing was stored or sent. Only the error's name is logged.
      logger.error("command signing failed", { error: err instanceof Error ? err.name : typeof err });
      return denied(new ApiError(503, "signer_unavailable"));
    }
    const message = utf8Encode(canonicalJson(envelope));
    if (message.length > MAX_ENVELOPE_BYTES) throw badRequest("invalid_command");

    const expiresAt = (nowS + ttlS) * 1000;
    const record: CommandRecord = {
      id: payload.cmd_id,
      deviceId: device.id,
      bindingId: binding.id,
      userId: auth.userId,
      command: parsed.command,
      params: parsed.params,
      idempotencyKey: input.idempotencyKey,
      status: "queued",
      reason: null,
      result: null,
      ctr,
      kid: payload.kid,
      signerKeyId,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      resultDeadlineAt: expiresAt + policy.resultTimeoutMs,
      ackedAt: null,
      completedAt: null,
      version: 1,
    };
    const stored = await commands.create(record);
    if (!stored.created) return this.replay(stored.record, parsed, seesLocation(binding, access));

    // Audited before anything leaves the server: no command is published without its audit line.
    try {
      await this.audit("created", record, auth.sessionId);
    } catch (err) {
      await this.transition(record.deviceId, record.id, (c) =>
        c.status === "queued" ? { ...c, status: "failed", reason: "AUDIT_FAILED" } : null,
      );
      throw err;
    }

    let published = true;
    try {
      await transport.publish(`v1/dev/${device.id}/cmd`, message, 1);
    } catch (err) {
      published = false;
      logger.warn("command publish failed", {
        commandId: record.id,
        error: err instanceof Error ? err.name : typeof err,
      });
    }
    // A fast device may already have acked: only a still-queued command moves here.
    const current =
      (await this.transition(record.deviceId, record.id, (c) =>
        c.status !== "queued"
          ? null
          : published
            ? { ...c, status: "sent" }
            : { ...c, status: "failed", reason: "PUBLISH_FAILED" },
      )) ??
      (await commands.get(record.deviceId, record.id)) ??
      record;
    await this.audit(published ? "sent" : "publish_failed", current, auth.sessionId);
    logger.info("command created", {
      commandId: record.id,
      deviceId: device.id,
      command: record.command,
      status: current.status,
    });
    return this.view(current, seesLocation(binding, access));
  }

  async get(userId: string, rawDeviceId: string, rawCommandId: string): Promise<CommandView> {
    const { device, binding, access } = await this.owned(userId, rawDeviceId);
    const id = commandIdSchema.safeParse(rawCommandId);
    if (!id.success) throw badRequest("invalid_id");
    const c = await this.deps.commands.get(device.id, id.data);
    if (!c || c.bindingId !== binding.id || c.userId !== userId) throw notFound();
    return this.view(c, seesLocation(binding, access));
  }

  async list(userId: string, rawDeviceId: string, input: CommandListInput): Promise<CommandPage> {
    const { device, binding, access } = await this.owned(userId, rawDeviceId);
    const limit = input.limit ?? DEFAULT_PAGE;
    let before: { createdAt: number; id: string } | null = null;
    if (input.cursor !== undefined) {
      const dot = input.cursor.indexOf(".");
      before = { createdAt: Number(input.cursor.slice(0, dot)), id: input.cursor.slice(dot + 1) };
    }
    const rows = await this.deps.commands.list({
      deviceId: device.id,
      bindingId: binding.id,
      before,
      limit: limit + 1,
    });
    const page = rows.slice(0, limit).filter((c) => c.userId === userId);
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      items: page.map((c) => this.view(c, seesLocation(binding, access))),
      nextCursor: last === undefined ? null : `${last.createdAt}.${last.id}`,
    };
  }

  // --- device replies (MQTT bridge) ----------------------------------------------------------------------

  async ingestAck(deviceId: string, payload: Uint8Array): Promise<CommandReplyOutcome> {
    const pre = await this.preReply(deviceId, payload);
    if (!pre.ok) return pre.outcome;
    const ack = commandAckSchema.safeParse(pre.value);
    if (!ack.success) return "schema";
    const now = this.deps.clock.now();
    const seen: { status: CommandStatus | null; mismatch: boolean } = { status: null, mismatch: false };
    const updated = await this.transition(deviceId, ack.data.cmd_id, (c) => {
      seen.status = c.status;
      // Counter and command are part of what was signed: an ack naming others is not for this command.
      if (c.ctr !== ack.data.ctr || c.command !== ack.data.cmd) {
        seen.mismatch = true;
        return null;
      }
      return c.status === "queued" || c.status === "sent" ? { ...c, status: "acked", ackedAt: now } : null;
    });
    if (updated === undefined) return "unknown_command";
    if (seen.mismatch) return "mismatch";
    if (updated === null) return seen.status === "expired" ? "late_ack" : "duplicate";
    await this.audit("acked", updated, null);
    return "acked";
  }

  async ingestResult(deviceId: string, payload: Uint8Array): Promise<CommandReplyOutcome> {
    const pre = await this.preReply(deviceId, payload);
    if (!pre.ok) return pre.outcome;
    const parsed = commandResultSchema.safeParse(pre.value);
    if (!parsed.success) return "schema";
    const msg = parsed.data;
    const binding = (await this.deps.devices.get(deviceId))?.binding ?? null;
    const now = this.deps.clock.now();
    const status = RESULT_TO_STATUS[msg.status];
    const reason = msg.reason ?? (msg.status === "OK" ? null : msg.status);
    const parsedData =
      status === "succeeded" && msg.data !== undefined ? parseResultData(msg.cmd, msg.data) : null;
    // Without location consent a location is not even stored (SECURITY.md §6).
    const data = parsedData === null ? null : withoutLocation(parsedData, binding?.locationConsent === true);

    const seen: { otherBinding: boolean; mismatch: boolean } = { otherBinding: false, mismatch: false };
    const updated = await this.transition(deviceId, msg.cmd_id, (c) => {
      if (binding === null || binding.id !== c.bindingId) {
        seen.otherBinding = true;
        return null;
      }
      if (c.ctr !== msg.ctr || c.command !== msg.cmd) {
        seen.mismatch = true;
        return null;
      }
      // The device's word wins over our own guesses (expired, publish failure): it did (or refused) it.
      const open = !FINAL.has(c.status) || (c.status === "failed" && c.reason === "PUBLISH_FAILED");
      if (!open) return null;
      const result = data === null || Object.keys(data).length === 0 ? null : data;
      return { ...c, status, reason, result, ackedAt: c.ackedAt ?? now, completedAt: now };
    });
    if (updated === undefined || seen.otherBinding) return "unknown_command";
    if (seen.mismatch) return "mismatch";
    if (updated === null) return "duplicate";
    await this.audit("completed", updated, null);
    if (msg.reason === "UNKNOWN_KID") await this.deps.kidSync?.unknownKid(deviceId);
    return "completed";
  }

  // --- jobs -------------------------------------------------------------------------------------------

  /** Marks open commands past their deadline as expired (NO_ACK / NO_RESULT). Returns how many. */
  async expireStale(): Promise<number> {
    let expired = 0;
    for (let page = 0; page < EXPIRY_MAX_PAGES; page++) {
      const now = this.deps.clock.now();
      const due = await this.deps.commands.listExpirable(now, EXPIRY_PAGE);
      for (const c of due) {
        const updated = await this.transition(c.deviceId, c.id, (cur) => {
          if (cur.status === "acked" && cur.resultDeadlineAt < now) {
            return { ...cur, status: "expired", reason: "NO_RESULT" };
          }
          if ((cur.status === "queued" || cur.status === "sent") && cur.expiresAt < now) {
            return { ...cur, status: "expired", reason: "NO_ACK" };
          }
          return null;
        });
        if (updated) {
          expired += 1;
          await this.audit("expired", updated, null);
        }
      }
      if (due.length < EXPIRY_PAGE) break;
    }
    return expired;
  }

  /** Retention: deletes command records older than the policy (the audit log stays). */
  async purgeExpired(): Promise<number> {
    const cutoff = this.deps.clock.now() - this.deps.policy.retentionMs;
    const deleted = await this.deps.commands.deleteOlderThan(cutoff);
    this.deps.logger.info("command retention", { deleted });
    return deleted;
  }

  // --- internals ----------------------------------------------------------------------------------------

  /**
   * The caller's device (they own it or it is shared with them); 404 when it does not exist or they have
   * no access to it.
   */
  private async owned(
    userId: string,
    rawId: string,
  ): Promise<{ device: DeviceRecord; binding: DeviceBinding; access: EffectiveAccess }> {
    const parsed = deviceIdSchema.safeParse(rawId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    const binding = device?.binding ?? null;
    if (!device || binding === null) throw notFound();
    const access: EffectiveAccess | null =
      binding.userId === userId
        ? {
            role: "owner",
            kidRole: "owner",
            keySubject: userId,
            engineAllowed: true,
            locationAllowed: true,
            grant: null,
          }
        : ((await this.deps.access?.resolve(userId, device)) ?? null);
    if (access === null) throw notFound();
    return { device, binding, access };
  }

  /** An idempotent retry: the same command and parameters get the stored command, anything else 409. */
  private replay(
    existing: CommandRecord,
    requested: { command: CommandCode; params: CommandParams },
    locationConsent: boolean,
  ): CommandView {
    const same =
      existing.command === requested.command &&
      canonicalJson(existing.params) === canonicalJson(requested.params);
    if (!same) throw conflict("idempotency_conflict");
    return this.view(existing, locationConsent);
  }

  /**
   * Fixed-window limits (src/ports/repositories.ts RateLimiter), command-protocol §7.4: per device for each
   * command class and for all commands (shared by everyone: they protect the car), per user over all devices.
   * Someone other than the owner (a share, a fleet member) also has
   * - their own per-(device, user) buckets at `nonOwnerLimit`: one shared user alone leaves the owner a third;
   * - one bucket for all non-owners together at `nonOwnersLimit`: several of them still leave the owner a slot
   *   of every device limit of 2 or more.
   * A request that any limit refuses gives back the slots it took from the others: a refused request never
   * uses up anyone's limit. Returns the longest wait, or null when allowed.
   */
  private async checkRateLimits(
    userId: string,
    deviceId: string,
    command: CommandCode,
    owner: boolean,
  ): Promise<number | null> {
    const { limiter, policy } = this.deps;
    const cls = COMMAND_CLASS[command];
    const deviceRules: [string, RateRule][] = [
      ...policy.deviceClass[cls].map((r, i): [string, RateRule] => [`${cls}:${i}`, r]),
      ...policy.deviceAny.map((r, i): [string, RateRule] => [`any:${i}`, r]),
    ];
    const rules: [string, RateRule][] = [
      ...(owner
        ? []
        : [
            ...deviceRules.map(([k, r]): [string, RateRule] => [
              `cmd:dev:${deviceId}:u:${userId}:${k}`,
              { ...r, limit: nonOwnerLimit(r.limit) },
            ]),
            ...deviceRules.map(([k, r]): [string, RateRule] => [
              `cmd:dev:${deviceId}:others:${k}`,
              { ...r, limit: nonOwnersLimit(r.limit) },
            ]),
          ]),
      ...deviceRules.map(([k, r]): [string, RateRule] => [`cmd:dev:${deviceId}:${k}`, r]),
      ...policy.user.map((r, i): [string, RateRule] => [`cmd:user:${userId}:${i}`, r]),
    ];
    const taken: string[] = [];
    for (const [key, rule] of rules) {
      const result = await limiter.hit(key, rule.limit, rule.windowMs);
      if (!result.allowed) {
        for (const k of taken) await limiter.refund(k);
        return result.retryAfterMs;
      }
      taken.push(key);
    }
    return null;
  }

  /** Size, per-device rate and JSON checks shared by ack and result. */
  private async preReply(
    deviceId: string,
    payload: Uint8Array,
  ): Promise<{ ok: true; value: unknown } | { ok: false; outcome: CommandReplyOutcome }> {
    if (payload.length > MAX_REPLY_BYTES) return { ok: false, outcome: "too_large" };
    const limit = await this.deps.limiter.hit(
      `cmd-reply:dev:${deviceId}`,
      this.deps.policy.repliesPerDevicePerMinute,
      MINUTE,
    );
    if (!limit.allowed) return { ok: false, outcome: "rate_limited" };
    try {
      return { ok: true, value: JSON.parse(utf8Decode(payload)) as unknown };
    } catch {
      return { ok: false, outcome: "malformed" };
    }
  }

  /**
   * Read-modify-write with compare-and-set. `change` returns the next record or null for "no change".
   * Returns the stored record, null when nothing changed, undefined when the command does not exist.
   */
  private async transition(
    deviceId: string,
    id: string,
    change: (current: CommandRecord) => CommandRecord | null,
  ): Promise<CommandRecord | null | undefined> {
    for (let attempt = 0; attempt < CAS_RETRIES; attempt++) {
      const current = await this.deps.commands.get(deviceId, id);
      if (!current) return undefined;
      const changed = change(current);
      if (changed === null) return null;
      const next: CommandRecord = {
        ...changed,
        updatedAt: this.deps.clock.now(),
        version: current.version + 1,
      };
      if (await this.deps.commands.compareAndSet(next, current.version)) return next;
    }
    throw conflict("busy");
  }

  private async audit(event: CommandAuditEvent, c: CommandRecord, sessionId: string | null): Promise<void> {
    const entry: CommandAuditEntry = {
      id: randomUuid(),
      at: this.deps.clock.now(),
      event,
      userId: c.userId,
      sessionId,
      deviceId: c.deviceId,
      commandId: c.id,
      command: c.command,
      status: c.status,
      reason: c.reason,
      ctr: c.ctr,
      kid: c.kid,
      signerKeyId: c.signerKeyId,
      hasLocation: hasLocation(c.result),
    };
    await this.deps.audit.append(entry);
  }

  /** A refusal before signing. A failing audit write is logged and does not hide the refusal. */
  private async auditDenied(
    auth: AuthContext,
    deviceId: string,
    command: CommandCode,
    reason: string,
  ): Promise<void> {
    const entry: CommandAuditEntry = {
      id: randomUuid(),
      at: this.deps.clock.now(),
      event: "denied",
      userId: auth.userId,
      sessionId: auth.sessionId,
      deviceId,
      commandId: null,
      command,
      status: null,
      reason,
      ctr: null,
      kid: null,
      signerKeyId: null,
      hasLocation: false,
    };
    try {
      await this.deps.audit.append(entry);
    } catch (err) {
      this.deps.logger.error("command audit write failed", {
        error: err instanceof Error ? err.name : typeof err,
      });
    }
  }

  private view(c: CommandRecord, locationConsent: boolean): CommandView {
    const view: CommandView = {
      commandId: c.id,
      command: c.command,
      status: c.status,
      channel: "mqtt",
      createdAt: iso(c.createdAt),
      updatedAt: iso(c.updatedAt),
      expiresAt: iso(c.expiresAt),
    };
    if (c.reason !== null) view.reason = c.reason;
    const result = c.result === null ? null : withoutLocation(c.result, locationConsent);
    if (result !== null && Object.keys(result).length > 0) view.result = result;
    return view;
  }
}

/** Location fields go out only with the car's consent and, for a share, the owner's position switch. */
function seesLocation(binding: DeviceBinding, access: EffectiveAccess): boolean {
  return binding.locationConsent && access.locationAllowed;
}

function hasLocation(data: CommandResultData | null): boolean {
  return data !== null && LOCATION_KEYS.some((k) => k in data);
}

/** Drops location keys unless the binding has location consent (SECURITY.md §6). */
function withoutLocation(data: CommandResultData, consent: boolean): CommandResultData {
  const out: CommandResultData = {};
  for (const [key, value] of Object.entries(data)) {
    if (consent || !LOCATION_KEYS.includes(key)) out[key] = value;
  }
  return out;
}
