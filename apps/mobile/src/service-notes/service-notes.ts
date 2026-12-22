// Service notes (PLAN §7 `ServiceRecord`): maintenance done on a garage vehicle, such as an oil change, with
// the date, odometer, cost and a note. Kept on the phone and, when signed in, in the account through
// `/v1/sync` (kind "serviceNote"), like the garage.
//
// - Offline-first: every change is saved on the phone first and pushed at the next sync.
// - A note waits while its vehicle is not on the server yet. Removing a vehicle from the garage removes its
//   notes too (wired in ./index.ts).
// - Edited both here and elsewhere: the server's copy wins and the user is told (`overwritten`).
// - Tied to the first account it syncs with, like the garage; another account gets `other_account`.
// - Free text stays as the user wrote it here; the server masks VIN-like text in what it stores.
// - Nothing here logs notes, names or ids.

import { z } from "zod";
import { createStore } from "zustand";
import type { ServiceNotePushChange, SyncApi } from "../api/endpoints";
import type { PushResult, SyncRecord } from "../api/schemas";
import type { SyncStorage } from "../garage-sync/garage-sync";
import { newVehicleId } from "../store/garage";
import { type LoadError, loadErrorOf } from "../telematics/devices-store";

export const MAX_TITLE = 120;
export const MAX_NOTES = 4000;
export const MAX_ODOMETER_KM = 5_000_000;
export const MAX_COST_MNT = 1_000_000_000_000;
/** Notes kept on the phone at most (all vehicles together). */
export const MAX_SERVICE_NOTES = 2000;
export const PULL_PAGE = 200;
export const MAX_PULL_PAGES = 50;
export const PUSH_BATCH = 100;

export interface ServiceNote {
  id: string;
  vehicleId: string;
  /** YYYY-MM-DD, the day the work was done. */
  date: string;
  odometerKm: number | null;
  title: string;
  notes: string | null;
  /** Cost in tögrög. */
  costMnt: number | null;
  updatedAt: number;
}

export type ServiceNoteInput = Pick<ServiceNote, "date" | "odometerKm" | "title" | "notes" | "costMnt">;
export type ServiceNoteFieldError = "title" | "date" | "odometerKm" | "costMnt" | "notes";
export type ServiceNoteNotice = "overwritten" | "removed_elsewhere";
export type ServiceNotesStatus = "idle" | "syncing" | "error" | "signed_out" | "other_account";

export interface ServiceNotesState {
  /** Newest date first. */
  notes: ServiceNote[];
  hydrated: boolean;
  status: ServiceNotesStatus;
  error: LoadError | null;
  lastSyncedAt: number | null;
  /** Notes with changes not on the server yet. */
  pendingIds: string[];
  notices: ServiceNoteNotice[];
  hydrate(): Promise<void>;
  /** Returns the new note's id, or the first field that is not valid. */
  add(
    vehicleId: string,
    input: ServiceNoteInput,
  ): Promise<{ ok: true; id: string } | { ok: false; field: ServiceNoteFieldError }>;
  update(
    id: string,
    input: ServiceNoteInput,
  ): Promise<{ ok: true } | { ok: false; field: ServiceNoteFieldError }>;
  remove(id: string): Promise<void>;
  /** All notes of a vehicle that left the garage. */
  removeForVehicle(vehicleId: string): Promise<void>;
  sync(): Promise<void>;
  dismissNotices(): void;
  /**
   * Removes every note from this device, with what the sync remembered (web sign-out). Nothing is sent:
   * the account keeps its copy, and a later sign-in pulls it back. Changes not synced yet are lost.
   */
  wipe(): Promise<void>;
}

export interface ServiceNotesDeps {
  api: SyncApi;
  storage: SyncStorage;
  userId(): string | null;
  /** True once the garage sync has put this vehicle on the server. */
  vehicleOnServer(vehicleId: string): boolean;
  now?(): number;
  newId?(): string;
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (s: string) => DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

const noteFields = {
  date: z.string().refine(isDate),
  odometerKm: z.number().int().min(0).max(MAX_ODOMETER_KM).nullable(),
  title: z.string().min(1).max(MAX_TITLE),
  notes: z.string().max(MAX_NOTES).nullable(),
  costMnt: z.number().int().min(0).max(MAX_COST_MNT).nullable(),
};
const noteSchema = z.object({ id: uuid, vehicleId: uuid, updatedAt: z.number().int(), ...noteFields });
/** Note data in pulled records (apps/backend `serviceNoteSchema`). */
const remoteSchema = z.object({
  vehicleId: uuid,
  ...noteFields,
  odometerKm: noteFields.odometerKm.default(null),
  notes: noteFields.notes.default(null),
  costMnt: noteFields.costMnt.default(null),
});

const savedSchema = z.object({
  v: z.literal(1),
  userId: z.string().max(64).nullable(),
  cursor: z.string().regex(/^(0|[1-9]\d{0,15})$/),
  notes: z.array(noteSchema).max(MAX_SERVICE_NOTES),
  versions: z.record(uuid, z.number().int().min(1)),
  dirty: z.array(uuid),
  /** Deleted here: id -> server version (absent from the server: not kept). */
  deleted: z.record(uuid, z.number().int().min(1)),
  localOnly: z.array(uuid),
  lastSyncedAt: z.number().int().nullable(),
});
type Saved = z.infer<typeof savedSchema>;

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Trims and checks what the user typed; null fields stay null. */
export function normalizeInput(
  input: ServiceNoteInput,
): { ok: true; value: ServiceNoteInput } | { ok: false; field: ServiceNoteFieldError } {
  const title = input.title.trim();
  if (title.length === 0 || title.length > MAX_TITLE) return { ok: false, field: "title" };
  if (!isDate(input.date)) return { ok: false, field: "date" };
  const km = input.odometerKm;
  if (km !== null && (!Number.isInteger(km) || km < 0 || km > MAX_ODOMETER_KM))
    return { ok: false, field: "odometerKm" };
  const cost = input.costMnt;
  if (cost !== null && (!Number.isInteger(cost) || cost < 0 || cost > MAX_COST_MNT))
    return { ok: false, field: "costMnt" };
  const notes = input.notes?.trim() || null;
  if (notes !== null && notes.length > MAX_NOTES) return { ok: false, field: "notes" };
  return { ok: true, value: { date: input.date, odometerKm: km, title, notes, costMnt: cost } };
}

const byDateDesc = (a: ServiceNote, b: ServiceNote) =>
  a.date < b.date ? 1 : a.date > b.date ? -1 : b.updatedAt - a.updatedAt;

export function createServiceNotes(deps: ServiceNotesDeps) {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => newVehicleId());
  let boundUserId: string | null = null;
  let cursor = "0";
  let versions = new Map<string, number>();
  let dirty = new Set<string>();
  let deleted = new Map<string, number>();
  let localOnly = new Set<string>();
  let hydrating: Promise<void> | null = null;
  let running: Promise<void> | null = null;
  let again = false;

  return createStore<ServiceNotesState>()((set, get) => {
    const snapshot = (): Saved => ({
      v: 1,
      userId: boundUserId,
      cursor,
      notes: get().notes,
      versions: Object.fromEntries(versions),
      dirty: [...dirty],
      deleted: Object.fromEntries(deleted),
      localOnly: [...localOnly],
      lastSyncedAt: get().lastSyncedAt,
    });

    const pendingIds = () => [...dirty].filter((id) => !localOnly.has(id)).concat([...deleted.keys()]);

    const persist = async () => {
      set({ pendingIds: pendingIds() });
      try {
        await deps.storage.save(JSON.stringify(snapshot()));
      } catch {
        // Kept in memory; saved again with the next change.
      }
    };

    const setNotes = (notes: ServiceNote[]) =>
      set({ notes: [...notes].sort(byDateDesc).slice(0, MAX_SERVICE_NOTES) });

    const dropLocal = (id: string) => {
      setNotes(get().notes.filter((n) => n.id !== id));
      dirty.delete(id);
      localOnly.delete(id);
      versions.delete(id);
    };

    /** A server copy replaces the local one (pull, or a conflict: the server wins). */
    const applyRecord = (record: SyncRecord, notices: ServiceNoteNotice[]) => {
      if (record.kind !== "serviceNote") return;
      const local = get().notes.find((n) => n.id === record.id) ?? null;
      if (record.deleted) {
        if (deleted.has(record.id)) deleted.delete(record.id);
        if (local) {
          if (dirty.has(record.id)) notices.push("removed_elsewhere");
          dropLocal(record.id);
        }
        versions.delete(record.id);
        return;
      }
      if (deleted.has(record.id)) {
        // Deleted here: the delete goes up with the server's newest version.
        deleted.set(record.id, record.version);
        versions.set(record.id, record.version);
        return;
      }
      if ((versions.get(record.id) ?? 0) >= record.version && local) return; // already have it
      const data = remoteSchema.safeParse(record.data);
      if (!data.success) return;
      if (local && dirty.has(record.id)) notices.push("overwritten");
      dirty.delete(record.id);
      localOnly.delete(record.id);
      versions.set(record.id, record.version);
      const note: ServiceNote = { id: record.id, ...data.data, updatedAt: record.updatedAt };
      setNotes([...get().notes.filter((n) => n.id !== record.id), note]);
    };

    const pull = async (notices: ServiceNoteNotice[]) => {
      for (let page = 0; page < MAX_PULL_PAGES; page++) {
        const result = await deps.api.pull(cursor, PULL_PAGE);
        for (const record of result.changes) applyRecord(record, notices);
        cursor = result.cursor;
        if (!result.hasMore) return;
      }
    };

    const changes = (): ServiceNotePushChange[] => {
      const list: ServiceNotePushChange[] = [];
      for (const [id, version] of deleted) {
        list.push({ kind: "serviceNote", id, baseVersion: version, deleted: true });
      }
      for (const note of get().notes) {
        if (!dirty.has(note.id) || localOnly.has(note.id) || !deps.vehicleOnServer(note.vehicleId)) continue;
        const { vehicleId, date, odometerKm, title, notes, costMnt } = note;
        list.push({
          kind: "serviceNote",
          id: note.id,
          baseVersion: versions.get(note.id) ?? null,
          deleted: false,
          data: { vehicleId, date, odometerKm, title, notes, costMnt },
        });
      }
      return list;
    };

    const applyResult = (
      change: ServiceNotePushChange,
      result: PushResult | undefined,
      notices: ServiceNoteNotice[],
    ) => {
      if (!result) return;
      if ((result.status === "applied" || result.status === "unchanged") && result.version !== undefined) {
        if (change.deleted) {
          deleted.delete(change.id);
          versions.delete(change.id);
        } else {
          versions.set(change.id, result.version);
          dirty.delete(change.id);
        }
        return;
      }
      if (result.status === "conflict") {
        if (result.current) applyRecord(result.current, notices);
        else if (change.deleted)
          deleted.delete(change.id); // not on the server: nothing left to delete
        else if (change.baseVersion !== null) {
          notices.push("removed_elsewhere");
          dropLocal(change.id);
        }
        return;
      }
      if (result.status === "rejected") {
        if (change.deleted) deleted.delete(change.id);
        else if (result.reason !== "unknown_vehicle") localOnly.add(change.id);
      }
    };

    const push = async (notices: ServiceNoteNotice[]) => {
      const list = changes();
      for (let i = 0; i < list.length; i += PUSH_BATCH) {
        const batch = list.slice(i, i + PUSH_BATCH);
        const results = await deps.api.push(batch);
        batch.forEach((change, j) => applyResult(change, results[j], notices));
      }
    };

    const notify = (notices: ServiceNoteNotice[]) => {
      if (notices.length === 0) return;
      set((s) => ({ notices: [...new Set([...s.notices, ...notices])] }));
    };

    const runOnce = async () => {
      await get().hydrate();
      const userId = deps.userId();
      if (userId === null) return set({ status: "signed_out", error: null });
      if (boundUserId !== null && boundUserId !== userId)
        return set({ status: "other_account", error: null });
      set({ status: "syncing", error: null });
      const notices: ServiceNoteNotice[] = [];
      try {
        await pull(notices);
        await push(notices);
        boundUserId = userId;
        set({ status: "idle", lastSyncedAt: now() });
      } catch (err) {
        set({ status: "error", error: loadErrorOf(err) });
      } finally {
        notify(notices);
        await persist();
      }
    };

    return {
      notes: [],
      hydrated: false,
      status: "idle",
      error: null,
      lastSyncedAt: null,
      pendingIds: [],
      notices: [],

      hydrate() {
        return (hydrating ??= (async () => {
          const raw = await deps.storage.load().catch(() => null);
          const saved = savedSchema.safeParse(parseJson(raw));
          if (saved.success) {
            const d = saved.data;
            boundUserId = d.userId;
            cursor = d.cursor;
            versions = new Map(Object.entries(d.versions));
            dirty = new Set(d.dirty);
            deleted = new Map(Object.entries(d.deleted));
            localOnly = new Set(d.localOnly);
            set({ lastSyncedAt: d.lastSyncedAt });
            setNotes(d.notes);
          }
          set({ hydrated: true, pendingIds: pendingIds() });
        })());
      },

      async add(vehicleId, input) {
        await get().hydrate();
        const checked = normalizeInput(input);
        if (!checked.ok) return checked;
        const note: ServiceNote = { id: newId(), vehicleId, ...checked.value, updatedAt: now() };
        setNotes([...get().notes, note]);
        dirty.add(note.id);
        await persist();
        return { ok: true, id: note.id };
      },

      async update(id, input) {
        await get().hydrate();
        const checked = normalizeInput(input);
        if (!checked.ok) return checked;
        const current = get().notes.find((n) => n.id === id);
        if (!current) return { ok: true };
        setNotes(get().notes.map((n) => (n.id === id ? { ...n, ...checked.value, updatedAt: now() } : n)));
        dirty.add(id);
        localOnly.delete(id);
        await persist();
        return { ok: true };
      },

      async remove(id) {
        await get().hydrate();
        if (!get().notes.some((n) => n.id === id)) return;
        const version = versions.get(id);
        dropLocal(id);
        if (version !== undefined) deleted.set(id, version);
        await persist();
      },

      async removeForVehicle(vehicleId) {
        await get().hydrate();
        const ids = get()
          .notes.filter((n) => n.vehicleId === vehicleId)
          .map((n) => n.id);
        if (ids.length === 0) return;
        for (const id of ids) {
          const version = versions.get(id);
          dropLocal(id);
          if (version !== undefined) deleted.set(id, version);
        }
        await persist();
      },

      async sync() {
        if (running) {
          again = true;
          return running;
        }
        running = (async () => {
          do {
            again = false;
            await runOnce();
          } while (again);
        })();
        try {
          await running;
        } finally {
          running = null;
        }
      },

      dismissNotices: () => set({ notices: [] }),

      async wipe() {
        await get().hydrate();
        if (running) await running.catch(() => undefined);
        boundUserId = null;
        cursor = "0";
        versions = new Map();
        dirty = new Set();
        deleted = new Map();
        localOnly = new Set();
        set({ notes: [], status: "signed_out", error: null, lastSyncedAt: null, notices: [] });
        await persist();
      },
    };
  });
}
