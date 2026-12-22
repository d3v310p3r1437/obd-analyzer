// Offline-first sync of the garage with the signed-in user's vehicles on the server (`/v1/sync`).
//
// - The garage (store/garage.ts) is the source of truth for the screens and works without a network or an
//   account. Every change is saved on the phone (SyncStorage) and pushed at the next sync.
// - A sync pulls the server's changes since the saved cursor, merges them (model.ts, three-way per field),
//   then pushes what differs from the last known server state, with the server version it is based on.
//   A stale version comes back as a conflict with the server's copy, which is merged and pushed again.
// - The garage is tied to the first account it syncs with. Another account signing in on this phone gets
//   status `other_account` and nothing is pulled or pushed until the user chooses `useWithThisAccount`.
// - Nothing here logs names, VINs or ids.

import { z } from "zod";
import { createStore, type StoreApi } from "zustand";
import type { PushChangeBody, SyncApi } from "../api/endpoints";
import type { PushResult, SyncRecord } from "../api/schemas";
import type { GarageState, Vehicle } from "../store/garage";
import { type LoadError, loadErrorOf } from "../telematics/devices-store";
import {
  type SyncBase,
  type SyncNotice,
  baseAfterPush,
  mergeRemote,
  pushChangeFor,
  pushDeleteFor,
} from "./model";

/** Where the garage and the sync state are kept between app starts (SQLite in the app, memory in tests). */
export interface SyncStorage {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
}

export const PULL_PAGE = 200;
/** Server limit per push. */
export const PUSH_BATCH = 100;
/** Pull pages per sync at most (a first sync of a very large account finishes over several syncs). */
export const MAX_PULL_PAGES = 50;
/** Push rounds per sync: conflicts are merged and pushed again, at most this often. */
export const MAX_PUSH_ROUNDS = 3;
/** Notices kept for the screen. */
export const MAX_NOTICES = 20;

export type SyncStatus = "idle" | "syncing" | "error" | "signed_out" | "other_account";

export interface GarageSyncState {
  status: SyncStatus;
  /** Why the last sync failed (with status `error`). */
  error: LoadError | null;
  lastSyncedAt: number | null;
  /** Vehicles with changes not on the server yet (added, edited or removed on this phone). */
  pendingIds: string[];
  notices: SyncNotice[];
  /** Restores the saved garage; safe to call more than once. */
  hydrate(): Promise<void>;
  /** Pulls and pushes once (single flight: a call during a sync waits for it and then runs again). */
  sync(): Promise<void>;
  /**
   * With status `other_account`: the vehicles synced to the other account leave this phone (they stay in
   * that account on the server), vehicles never synced stay and go to this account at the next sync.
   */
  useWithThisAccount(): Promise<void>;
  /** Saves the garage now (called on every garage change). */
  persist(): Promise<void>;
  dismissNotices(): void;
  /**
   * Removes the garage from this device, with what the sync remembered, as if it had never been used here
   * (web sign-out). Nothing is sent: the account keeps its copy on the server, and a later sign-in pulls it
   * back. Changes not synced yet are lost. Call it only when signed out, so no sync can push the removal.
   */
  wipe(): Promise<void>;
}

export interface GarageSyncDeps {
  api: SyncApi;
  garage: StoreApi<GarageState>;
  storage: SyncStorage;
  /** The signed-in user's id, or null when signed out. */
  userId(): string | null;
  now?(): number;
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const vehicleSchema = z.object({
  id: uuid,
  name: z.string().max(200).nullable(),
  vin: z.string().max(40).nullable(),
  vinMasked: z.string().max(32).nullable(),
  shareVin: z.boolean().nullable(),
});
const baseSchema = z.object({
  version: z.number().int().min(1),
  name: z.string().max(200).nullable(),
  vinMasked: z.string().max(32).nullable(),
  vinShared: z.boolean(),
});
const savedSchema = z.object({
  v: z.literal(1),
  /** The account the garage syncs with; null before the first sync. */
  userId: z.string().max(64).nullable(),
  cursor: z.string().regex(/^(0|[1-9]\d{0,15})$/),
  vehicles: z.array(vehicleSchema).max(1000),
  bases: z.record(uuid, baseSchema),
  lastSyncedAt: z.number().int().nullable(),
});
type Saved = z.infer<typeof savedSchema>;

export function createGarageSync(deps: GarageSyncDeps) {
  const now = deps.now ?? Date.now;
  const garage = deps.garage;
  let boundUserId: string | null = null;
  let cursor = "0";
  let bases = new Map<string, SyncBase>();
  let hydrated: Promise<void> | null = null;
  let running: Promise<void> | null = null;
  let again = false;

  const localChanges = (): PushChangeBody[] => {
    const vehicles = garage.getState().vehicles;
    const ids = new Set(vehicles.map((v) => v.id));
    const changes: PushChangeBody[] = [];
    for (const v of vehicles) {
      if (!uuid.safeParse(v.id).success) continue; // made by an older build; stays on this phone
      const change = pushChangeFor(v, bases.get(v.id) ?? null);
      if (change !== null) changes.push(change);
    }
    for (const [id, base] of bases) if (!ids.has(id)) changes.push(pushDeleteFor(id, base));
    return changes;
  };

  return createStore<GarageSyncState>()((set, get) => {
    const snapshot = (): Saved => ({
      v: 1,
      userId: boundUserId,
      cursor,
      vehicles: garage.getState().vehicles.filter((v) => uuid.safeParse(v.id).success),
      bases: Object.fromEntries(bases),
      lastSyncedAt: get().lastSyncedAt,
    });

    const pendingIds = () => localChanges().map((c) => c.id);

    const persist = async () => {
      // Never save before the saved garage was read: that would overwrite it with a partial list.
      await get().hydrate();
      set({ pendingIds: pendingIds() });
      try {
        await deps.storage.save(JSON.stringify(snapshot()));
      } catch {
        // Kept in memory; saved again with the next change.
      }
    };

    const notify = (notices: SyncNotice[]) => {
      if (notices.length === 0) return;
      set((s) => ({ notices: [...s.notices, ...notices].slice(-MAX_NOTICES) }));
    };

    /** Merges one server record into the garage and the bases. */
    const applyRecord = (record: SyncRecord, notices: SyncNotice[]) => {
      if (record.kind !== "vehicle") return; // reports and service notes are not synced by the app yet
      const vehicles = garage.getState().vehicles;
      const local = vehicles.find((v) => v.id === record.id) ?? null;
      const result = mergeRemote(local, bases.get(record.id) ?? null, record);
      for (const code of result.notices) notices.push({ code, vehicleId: record.id });
      if (result.base === null) bases.delete(record.id);
      else bases.set(record.id, result.base);
      if (result.vehicle === local) return;
      let next: Vehicle[];
      if (result.vehicle === null) next = vehicles.filter((v) => v.id !== record.id);
      else if (local === null) next = [...vehicles, result.vehicle];
      else {
        const merged = result.vehicle;
        next = vehicles.map((v) => (v.id === record.id ? merged : v));
      }
      garage.getState().replaceVehicles(next);
    };

    const applyPushResult = (change: PushChangeBody, result: PushResult, notices: SyncNotice[]) => {
      const base = bases.get(change.id) ?? null;
      if ((result.status === "applied" || result.status === "unchanged") && result.version !== undefined) {
        if (change.deleted) bases.delete(change.id);
        else bases.set(change.id, baseAfterPush(base, change, result.version));
        return;
      }
      if (result.status === "conflict" && result.reason === "duplicate_vin") {
        const v = garage.getState().vehicles.find((x) => x.id === change.id);
        if (v) {
          garage
            .getState()
            .replaceVehicles(
              garage.getState().vehicles.map((x) => (x.id === change.id ? { ...x, shareVin: null } : x)),
            );
        }
        notices.push({ code: "duplicate_vin", vehicleId: change.id });
        return;
      }
      if (result.status === "conflict" && result.current) {
        // Stale version, or the id already exists: merge the server's copy; what still differs goes again.
        applyRecord(result.current, notices);
        return;
      }
      if (result.status === "conflict" && change.deleted) {
        bases.delete(change.id); // already gone on the server
        return;
      }
      if (result.status === "conflict" && result.reason === "not_found") {
        bases.delete(change.id); // the server lost it: created again in the next round
        return;
      }
      notices.push({ code: "rejected", vehicleId: change.id });
    };

    const run = async () => {
      const userId = deps.userId();
      if (userId === null) {
        set({ status: "signed_out" });
        return;
      }
      await get().hydrate();
      if (boundUserId !== null && boundUserId !== userId) {
        set({ status: "other_account" });
        return;
      }
      set({ status: "syncing", error: null });
      const notices: SyncNotice[] = [];
      try {
        // 1. Pull everything new since the cursor.
        for (let page = 0; page < MAX_PULL_PAGES; page++) {
          const res = await deps.api.pull(cursor, PULL_PAGE);
          if (deps.userId() !== userId) return; // signed out or switched account meanwhile
          boundUserId = userId;
          for (const record of res.changes) applyRecord(record, notices);
          cursor = res.cursor;
          await persist();
          if (!res.hasMore) break;
        }
        // 2. Push local changes; conflicts are merged and pushed again.
        const refused = new Set<string>();
        for (let round = 0; round < MAX_PUSH_ROUNDS; round++) {
          const changes = localChanges().filter((c) => !refused.has(c.id));
          if (changes.length === 0) break;
          for (let i = 0; i < changes.length; i += PUSH_BATCH) {
            const batch = changes.slice(i, i + PUSH_BATCH);
            const results = await deps.api.push(batch);
            if (deps.userId() !== userId) return;
            boundUserId = userId;
            batch.forEach((change, j) => {
              const result = results.find((r) => r.id === change.id) ?? results[j];
              if (!result) return;
              const before = notices.length;
              applyPushResult(change, result, notices);
              if (notices.slice(before).some((n) => n.code === "rejected")) refused.add(change.id);
            });
            await persist();
          }
        }
        set({ status: "idle", lastSyncedAt: now() });
        await persist();
      } catch (err) {
        set({ status: "error", error: loadErrorOf(err) });
        await persist();
      } finally {
        // Left early (signed out or another account meanwhile): the next sync sets the real status.
        if (get().status === "syncing") set({ status: "idle" });
        notify(notices);
      }
    };

    return {
      status: "signed_out",
      error: null,
      lastSyncedAt: null,
      pendingIds: [],
      notices: [],

      hydrate() {
        hydrated ??= (async () => {
          let saved: Saved | null;
          try {
            const raw = await deps.storage.load();
            const parsed = raw === null ? null : savedSchema.safeParse(JSON.parse(raw));
            saved = parsed?.success ? parsed.data : null;
          } catch {
            saved = null; // unreadable: start empty; the server copy comes back with the next sync
          }
          if (saved !== null) {
            boundUserId = saved.userId;
            cursor = saved.cursor;
            bases = new Map(Object.entries(saved.bases));
            // Vehicles added before the saved garage was read (e.g. the first connection) are kept too.
            const savedIds = new Set(saved.vehicles.map((v) => v.id));
            const added = garage.getState().vehicles.filter((v) => !savedIds.has(v.id));
            garage.getState().replaceVehicles([...saved.vehicles, ...added]);
            set({ lastSyncedAt: saved.lastSyncedAt });
          }
          set({ pendingIds: pendingIds() });
        })();
        return hydrated;
      },

      async sync() {
        if (running) {
          again = true;
          return running;
        }
        running = (async () => {
          do {
            again = false;
            await run();
          } while (again);
        })().finally(() => {
          running = null;
        });
        return running;
      },

      async useWithThisAccount() {
        if (running) await running;
        const userId = deps.userId();
        if (userId === null || boundUserId === null || boundUserId === userId) return;
        const synced = new Set(bases.keys());
        garage.getState().replaceVehicles(garage.getState().vehicles.filter((v) => !synced.has(v.id)));
        bases = new Map();
        cursor = "0";
        boundUserId = null;
        set({ lastSyncedAt: null, notices: [], status: "idle" });
        await persist();
        await get().sync();
      },

      persist,

      dismissNotices() {
        set({ notices: [] });
      },

      async wipe() {
        await get().hydrate();
        if (running) await running.catch(() => undefined);
        bases = new Map();
        cursor = "0";
        boundUserId = null;
        garage.getState().replaceVehicles([]);
        set({ status: "signed_out", error: null, lastSyncedAt: null, pendingIds: [], notices: [] });
        await persist();
      },
    };
  });
}
