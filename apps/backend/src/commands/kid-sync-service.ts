import { utf8Decode, utf8Encode } from "@obda/core";
import {
  KID_TABLE_MAX_ENTRIES,
  KID_TABLE_MAX_ENVELOPE_BYTES,
  type KidTableEntry,
  type KidTablePayload,
  canonicalJson,
  kidTableAckSchema,
  kidTablePayloadSchema,
} from "@obda/protocol";
import type { KidSyncPolicy } from "../config.js";
import type { CommandSigner, CommandStore } from "../ports/commands.js";
import type { DeviceRecord, DeviceRepository } from "../ports/devices.js";
import type {
  KidSyncAuditEvent,
  KidSyncAuditStore,
  KidSyncState,
  KidSyncStore,
  KidSyncTrigger,
} from "../ports/kid-sync.js";
import type { MqttTransport } from "../ports/mqtt.js";
import type { RateLimiter } from "../ports/repositories.js";
import type { SmsKeyState, SmsKeyStateStore } from "../ports/sms-key-state.js";
import type { Clock } from "../shared/clock.js";
import { type ServerKeys, randomUuid } from "../shared/crypto.js";
import type { Logger } from "../shared/logger.js";
import type { ActiveShareKey, AccessResolver } from "../access/access-service.js";
import { userKid } from "./schema.js";

/** What happened to one device ack; the MQTT bridge counts these, nothing is logged per message. */
export type KidAckOutcome =
  | "acked"
  | "duplicate"
  | "stale_ack"
  | "rejected"
  | "resync"
  | "unknown_device"
  | "rate_limited"
  | "too_large"
  | "malformed"
  | "schema";

/** What one look at a device's table did (tests and logs). */
export type KidSyncResult =
  "sent" | "resent" | "up_to_date" | "nothing" | "unknown_device" | "publish_failed" | "too_large" | "busy";

/** Entry points of the MQTT bridge. `deviceId` comes from the topic, never from a payload. */
export interface KidSyncIngest {
  ingestAck(deviceId: string, payload: Uint8Array): Promise<KidAckOutcome>;
  /** The device just sent something the server accepted (telemetry, event): resend an unconfirmed table. */
  deviceSeen(deviceId: string): Promise<void>;
}

/** Hooks of the device and command services. Never throw. */
export interface KidSyncHooks {
  /** The device's ownership changed (claim, unbind, account deletion). */
  deviceChanged(deviceId: string, trigger: KidSyncTrigger): Promise<void>;
  /** A command result said UNKNOWN_KID: the device may have lost its table. */
  unknownKid(deviceId: string): Promise<void>;
}

export interface KidSyncServiceDeps {
  store: KidSyncStore;
  audit: KidSyncAuditStore;
  devices: DeviceRepository;
  /** Must have a key and `signKidTable` (checked by the constructor). */
  signer: CommandSigner;
  transport: MqttTransport;
  limiter: RateLimiter;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: KidSyncPolicy;
  /** The device's active shares (docs/specs/access-control.md); none when absent. */
  shares?: Pick<AccessResolver, "activeShareKeys">;
  /** Key generations and SMS grant floors (`gen`, `ctr_floor`); all generation 0 without a floor when absent. */
  smsKeys?: Pick<SmsKeyStateStore, "listForDevice">;
  /** The device's last server counter (`mqtt_ctr_floor`); none when absent. */
  counters?: Pick<CommandStore, "lastCounter">;
}

const CAS_RETRIES = 3;
const MAX_ACK_BYTES = 256;
const MINUTE = 60_000;
/** Worst case of the parts that change per send: a 64-byte signature and 10-digit times. */
const SIZE_PROBE_SIG = "A".repeat(86);
const SIZE_PROBE_TIME = 4_294_967_295;
/** Upper bound of the per-device throttle map (one entry per device seen recently). */
const MAX_THROTTLE_ENTRIES = 100_000;
/**
 * How far an SMS counter floor is raised toward the send time (command-protocol §9.2): the app's SMS counter
 * is at least its own clock's unix seconds, so a floor of `now − 1 h` refuses every SMS older than an hour
 * (high-risk ones are refused after 300 s by their `ts` anyway) while a phone clock up to an hour behind
 * still gets through.
 */
export const SMS_CTR_FLOOR_SLACK_SECONDS = 3_600;

/**
 * Kid table sync (command-protocol §9, proposal; KID_SYNC=on). Keeps each device's kid table (§2) in step with
 * its ownership: the current owner's kid is active, the kids of earlier owners stay listed as revoked while
 * there is room. Every change is a new `table_ver` (strictly increasing, unix-time floor), signed with the
 * command key (`CommandSigner.signKidTable`) and published to `v1/dev/{device_id}/admin` (QoS 1, not
 * retained). A table the device has not confirmed is resent (re-signed, same version and entries) when the
 * device is seen again; the device's `admin_ack` confirms it.
 *
 * The device re-checks everything (signature, device, version, expiry, no un-revoking) and replaces its
 * whole table at once, so an unbind can never leave the previous owner's kid active next to the new one.
 */
export class KidSyncService implements KidSyncIngest, KidSyncHooks {
  /** deviceId → when it was last looked at because it was seen (or reported UNKNOWN_KID). Per process. */
  private readonly lastLook = new Map<string, number>();
  private readonly signKidTable: NonNullable<CommandSigner["signKidTable"]>;
  private readonly signerKeyId: string;

  constructor(private readonly deps: KidSyncServiceDeps) {
    const sign = deps.signer.signKidTable?.bind(deps.signer);
    if (sign === undefined || deps.signer.keyId === null) {
      throw new Error(`KID_SYNC: the "${deps.signer.name}" signer cannot sign kid tables`);
    }
    this.signKidTable = sign;
    this.signerKeyId = deps.signer.keyId;
  }

  // --- hooks ---------------------------------------------------------------------------------------------

  async deviceChanged(deviceId: string, trigger: KidSyncTrigger): Promise<void> {
    await this.guard(() => this.reconcile(deviceId, trigger));
  }

  async unknownKid(deviceId: string): Promise<void> {
    if (!this.due(`unknown_kid:${deviceId}`, this.deps.policy.resendIntervalMs)) return;
    await this.guard(() => this.reconcile(deviceId, "unknown_kid", { resend: true }));
  }

  async deviceSeen(deviceId: string): Promise<void> {
    // A quarter of the resend interval: a resend is at most that late, and a chatty device costs one store
    // read per period, not one per message.
    if (!this.due(`seen:${deviceId}`, this.deps.policy.resendIntervalMs / 4)) return;
    await this.guard(() => this.reconcile(deviceId, "seen"));
  }

  // --- the table ---------------------------------------------------------------------------------------

  /**
   * Builds the table the device should hold and sends it when it changed (new version), when the device
   * reported a newer version than ours (new version above it), or when it is unconfirmed and the resend
   * interval has passed (`resend` skips the interval).
   */
  async reconcile(
    deviceId: string,
    trigger: KidSyncTrigger,
    options: { resend?: boolean } = {},
  ): Promise<KidSyncResult> {
    const { store, devices, clock, policy } = this.deps;
    for (let attempt = 0; attempt < CAS_RETRIES; attempt++) {
      const device = await devices.get(deviceId);
      if (!device) return "unknown_device";
      const state = await store.get(deviceId);
      const shares = (await this.deps.shares?.activeShareKeys(device)) ?? [];
      const smsKeys = (await this.deps.smsKeys?.listForDevice(device.id)) ?? [];
      const built = this.desiredEntries(device, state?.entries ?? [], shares, smsKeys);
      if (built === null) {
        await this.auditRaw("too_large", deviceId, state?.version ?? 0, [], trigger, null, null);
        return "too_large";
      }
      if (state === null && built.length === 0) return "nothing";
      const now = clock.now();

      const same = state !== null && canonicalJson(state.entries) === canonicalJson(built);
      if (state !== null && same && state.deviceVersion < state.version) {
        const unconfirmed = state.ackedVersion !== state.version;
        const intervalOver = state.sentAt === null || now - state.sentAt >= policy.resendIntervalMs;
        if (!options.resend && !(unconfirmed && intervalOver)) return "up_to_date";
        return (await this.send(state, trigger, true)) ? "resent" : "publish_failed";
      }

      const nowS = Math.floor(now / 1000);
      const version = Math.max((state?.version ?? 0) + 1, nowS, (state?.deviceVersion ?? 0) + 1);
      const next: KidSyncState = {
        deviceId,
        version,
        entries: built,
        deviceVersion: state?.deviceVersion ?? 0,
        ackedVersion: state?.ackedVersion ?? 0,
        sentAt: null,
        sendCount: 0,
        lastAck: null,
        updatedAt: now,
        rev: (state?.rev ?? 0) + 1,
      };
      if (!(await store.compareAndSet(next, state?.rev ?? null))) continue;
      return (await this.send(next, trigger, false)) ? "sent" : "publish_failed";
    }
    return "busy";
  }

  /**
   * The current owner's kid and the kids of the active shares (active), then the earlier table's other kids
   * as revoked (newest first), at most
   * KID_TABLE_MAX_ENTRIES and small enough for one message: the oldest revoked entries go first. Null when
   * the active entries alone do not fit. An active entry carries its subject's key generation (`gen`, a lost
   * phone's old kid then falls to the revoked ones) and, once an SMS key of that generation was handed out,
   * the grant's counter floor (`ctr_floor`). Revoked entries keep `gen` (it is part of the kid's identity on
   * the device) and drop `ctr_floor`.
   */
  desiredEntries(
    device: DeviceRecord,
    previous: readonly KidTableEntry[],
    shares: readonly ActiveShareKey[] = [],
    smsKeys: readonly SmsKeyState[] = [],
  ): KidTableEntry[] | null {
    const bySubject = new Map(smsKeys.map((s) => [s.subject, s]));
    const activeEntry = (subject: string, role: KidTableEntry["role"]): KidTableEntry => {
      const sms = bySubject.get(subject);
      const gen = sms?.gen ?? 0;
      return {
        ...(sms !== undefined && sms.ctrFloor > 0 ? { ctr_floor: sms.ctrFloor } : {}),
        epoch: device.keyEpoch,
        ...(gen > 0 ? { gen } : {}),
        kid: userKid(this.deps.keys, device.id, subject, device.keyEpoch, gen),
        revoked: false,
        role,
        user_id: subject,
      };
    };
    const active: KidTableEntry[] = [];
    const binding = device.binding;
    if (binding !== null) {
      active.push(activeEntry(binding.userId, "owner"));
      // Shares after the owner, oldest first. Each has its own key subject (`grantSubject`), so its kid is
      // new even for a person shared before: the device never un-revokes a kid.
      for (const share of shares) active.push(activeEntry(share.keySubject, share.kidRole));
    }
    const activeKids = new Set(active.map((e) => e.kid));
    const revoked: KidTableEntry[] = previous
      .filter((e) => !activeKids.has(e.kid))
      .map((e): KidTableEntry => ({
        epoch: e.epoch,
        ...(e.gen !== undefined ? { gen: e.gen } : {}),
        kid: e.kid,
        revoked: true,
        role: e.role,
        user_id: e.user_id,
      }));
    const entries = [...active, ...revoked].slice(0, KID_TABLE_MAX_ENTRIES);
    while (!this.fits(device.id, entries)) {
      if (entries.length <= active.length) return null;
      entries.pop();
    }
    return entries;
  }

  /** The worst-case envelope of these entries fits in one device message (floors at their widest too). */
  private fits(deviceId: string, kids: KidTableEntry[]): boolean {
    const payload: KidTablePayload = {
      device_id: deviceId,
      expires_at: SIZE_PROBE_TIME,
      issued_at: SIZE_PROBE_TIME,
      kids: kids.map((e) => (e.ctr_floor === undefined ? e : { ...e, ctr_floor: SIZE_PROBE_TIME })),
      mqtt_ctr_floor: SIZE_PROBE_TIME,
      table_ver: SIZE_PROBE_TIME,
      type: "kid_table",
      v: 1,
    };
    return utf8Encode(canonicalJson({ payload, sig: SIZE_PROBE_SIG })).length <= KID_TABLE_MAX_ENVELOPE_BYTES;
  }

  /**
   * Signs `state` afresh (new issued_at/expires_at) and publishes it. True when the broker took it.
   *
   * The counter floors are worked out now, not stored with the version (command-protocol §9.2): every send,
   * a resend of the same version too, carries the device's last server counter (`mqtt_ctr_floor`) and raises
   * each SMS floor to `now − SMS_CTR_FLOOR_SLACK_SECONDS`. A device that holds the version answers CURRENT and
   * changes nothing; one that lost its counters (NVS erased, kver 0) applies the version with today's floors.
   */
  private async send(state: KidSyncState, trigger: KidSyncTrigger, resend: boolean): Promise<boolean> {
    const { transport, clock, policy, logger } = this.deps;
    const now = clock.now();
    const nowS = Math.floor(now / 1000);
    const lastCounter = Math.min(
      (await this.deps.counters?.lastCounter(state.deviceId)) ?? 0,
      SIZE_PROBE_TIME,
    );
    const smsFloor = Math.max(1, nowS - SMS_CTR_FLOOR_SLACK_SECONDS);
    const payload = kidTablePayloadSchema.parse({
      device_id: state.deviceId,
      expires_at: nowS + Math.max(1, Math.floor(policy.ttlMs / 1000)),
      issued_at: nowS,
      kids: state.entries.map((e) =>
        e.ctr_floor === undefined || e.revoked ? e : { ...e, ctr_floor: Math.max(e.ctr_floor, smsFloor) },
      ),
      ...(lastCounter > 0 ? { mqtt_ctr_floor: lastCounter } : {}),
      table_ver: state.version,
      type: "kid_table",
      v: 1,
    });
    const envelope = await this.signKidTable(payload);
    const message = utf8Encode(canonicalJson(envelope));
    if (message.length > KID_TABLE_MAX_ENVELOPE_BYTES) {
      // Not possible after desiredEntries; refuse rather than send what the device would drop.
      await this.audit("too_large", state, trigger, null);
      return false;
    }
    let published = true;
    try {
      await transport.publish(`v1/dev/${state.deviceId}/admin`, message, 1);
    } catch (err) {
      published = false;
      logger.warn("kid table publish failed", {
        deviceId: state.deviceId,
        error: err instanceof Error ? err.name : typeof err,
      });
    }
    await this.audit(published ? "sent" : "publish_failed", state, trigger, resend ? "RESEND" : null);
    if (published) {
      // Best effort: a lost update only means one more resend.
      await this.update(state.deviceId, (s) =>
        s.version === state.version ? { ...s, sentAt: now, sendCount: s.sendCount + 1 } : null,
      );
      logger.info("kid table sent", { deviceId: state.deviceId, tableVersion: state.version, resend });
    }
    return published;
  }

  // --- device acks (MQTT bridge) -----------------------------------------------------------------------

  async ingestAck(deviceId: string, payload: Uint8Array): Promise<KidAckOutcome> {
    const { limiter, policy, store } = this.deps;
    if (payload.length > MAX_ACK_BYTES) return "too_large";
    const limit = await limiter.hit(`kid-ack:dev:${deviceId}`, policy.acksPerDevicePerMinute, MINUTE);
    if (!limit.allowed) return "rate_limited";
    let value: unknown;
    try {
      value = JSON.parse(utf8Decode(payload)) as unknown;
    } catch {
      return "malformed";
    }
    const parsed = kidTableAckSchema.safeParse(value);
    if (!parsed.success) return "schema";
    const ack = parsed.data;
    const state = await store.get(deviceId);
    if (state === null) return "unknown_device";

    if (ack.cur_ver > state.version) {
      // The device holds a version we do not know (our state was lost): go above it.
      await this.update(deviceId, (s) =>
        ack.cur_ver > s.deviceVersion ? { ...s, deviceVersion: ack.cur_ver } : null,
      );
      await this.audit("resync", state, "ack", null);
      await this.guard(() => this.reconcile(deviceId, "ack"));
      return "resync";
    }
    if (ack.status === "REJECTED") {
      if (ack.table_ver !== state.version) return "stale_ack";
      const lastAck = `REJECTED:${ack.reason ?? ""}`;
      await this.update(deviceId, (s) => (s.version === state.version ? { ...s, lastAck } : null));
      await this.audit("rejected", state, "ack", ack.reason ?? null);
      return "rejected";
    }
    if (ack.cur_ver !== state.version) return "stale_ack";
    if (state.ackedVersion === state.version) return "duplicate";
    const confirmed = await this.update(deviceId, (s) =>
      s.version === state.version && s.ackedVersion !== s.version
        ? { ...s, ackedVersion: s.version, lastAck: ack.status }
        : null,
    );
    if (confirmed === null) return "duplicate";
    await this.audit("acked", state, "ack", ack.status === "APPLIED" ? null : ack.status);
    return "acked";
  }

  // --- internals ----------------------------------------------------------------------------------------

  /** True at most once per `periodMs` and key (per process). */
  private due(key: string, periodMs: number): boolean {
    const now = this.deps.clock.now();
    const last = this.lastLook.get(key);
    if (last !== undefined && now - last < periodMs) return false;
    if (this.lastLook.size >= MAX_THROTTLE_ENTRIES) this.lastLook.clear();
    this.lastLook.set(key, now);
    return true;
  }

  /** Runs a sync step for a hook: failures are logged (error name only) and never reach the caller. */
  private async guard(step: () => Promise<unknown>): Promise<void> {
    try {
      await step();
    } catch (err) {
      this.deps.logger.error("kid sync failed", { error: err instanceof Error ? err.name : typeof err });
    }
  }

  /** Read-modify-write with compare-and-set; `change` returns null for "no change". */
  private async update(
    deviceId: string,
    change: (current: KidSyncState) => KidSyncState | null,
  ): Promise<KidSyncState | null> {
    for (let attempt = 0; attempt < CAS_RETRIES; attempt++) {
      const current = await this.deps.store.get(deviceId);
      if (current === null) return null;
      const changed = change(current);
      if (changed === null) return null;
      const next = { ...changed, updatedAt: this.deps.clock.now(), rev: current.rev + 1 };
      if (await this.deps.store.compareAndSet(next, current.rev)) return next;
    }
    return null;
  }

  private async audit(
    event: KidSyncAuditEvent,
    state: KidSyncState,
    trigger: KidSyncTrigger,
    reason: string | null,
  ): Promise<void> {
    await this.auditRaw(
      event,
      state.deviceId,
      state.version,
      state.entries,
      trigger,
      reason,
      this.signerKeyId,
    );
  }

  private async auditRaw(
    event: KidSyncAuditEvent,
    deviceId: string,
    tableVersion: number,
    entries: readonly KidTableEntry[],
    trigger: KidSyncTrigger,
    reason: string | null,
    signerKeyId: string | null,
  ): Promise<void> {
    await this.deps.audit.append({
      id: randomUuid(),
      at: this.deps.clock.now(),
      event,
      deviceId,
      tableVersion,
      activeKids: entries.filter((e) => !e.revoked).length,
      revokedKids: entries.filter((e) => e.revoked).length,
      trigger,
      reason,
      signerKeyId,
    });
  }
}
