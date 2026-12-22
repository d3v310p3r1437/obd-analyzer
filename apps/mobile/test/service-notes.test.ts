import { describe, expect, it } from "vitest";
import type { ServiceNotePushChange, SyncApi } from "../src/api/endpoints";
import { ApiError } from "../src/api/http";
import type { PushResult, SyncRecord } from "../src/api/schemas";
import { createMemorySyncStorage } from "../src/garage-sync/sqlite-storage";
import {
  type ServiceNoteInput,
  createServiceNotes,
  normalizeInput,
} from "../src/service-notes/service-notes";

const CAR = "00000000-0000-4000-8000-0000000000aa";
const OIL: ServiceNoteInput = {
  date: "2026-11-02",
  odometerKm: 152_300,
  title: " Тос солих ",
  notes: "  ",
  costMnt: 180_000,
};

/** In-memory copy of the backend's service note sync rules (apps/backend/src/sync). */
class FakeServer {
  records = new Map<string, { version: number; seq: number; data: unknown | null }>();
  seq = 0;
  offline = false;
  vehicles = new Set([CAR]);
  pushes: ServiceNotePushChange[][] = [];

  view(id: string): SyncRecord {
    const r = this.records.get(id)!;
    return {
      kind: "serviceNote",
      id,
      version: r.version,
      createdAt: 1,
      updatedAt: 9,
      deleted: r.data === null,
      data: r.data,
    };
  }

  write(id: string, data: unknown | null) {
    const cur = this.records.get(id);
    this.records.set(id, { version: (cur?.version ?? 0) + 1, seq: ++this.seq, data });
  }

  api: SyncApi = {
    pull: (cursor, limit) => {
      if (this.offline) return Promise.reject(new ApiError("network"));
      const after = Number(cursor);
      const all = [...this.records.entries()]
        .filter(([, r]) => r.seq > after)
        .sort((a, b) => a[1].seq - b[1].seq);
      const page = all.slice(0, limit);
      return Promise.resolve({
        changes: page.map(([id]) => this.view(id)),
        cursor: String(page.at(-1)?.[1].seq ?? after),
        hasMore: all.length > limit,
      });
    },
    push: (changes) => {
      if (this.offline) return Promise.reject(new ApiError("network"));
      const notes = changes as ServiceNotePushChange[];
      this.pushes.push(notes);
      return Promise.resolve(notes.map((c) => this.apply(c)));
    },
  };

  private apply(c: ServiceNotePushChange): PushResult {
    const cur = this.records.get(c.id);
    const base = { kind: c.kind, id: c.id };
    if ((cur?.version ?? null) !== c.baseVersion) {
      return {
        ...base,
        status: "conflict",
        reason: "version_conflict",
        current: cur ? this.view(c.id) : null,
      };
    }
    if (c.deleted) {
      this.write(c.id, null);
      return { ...base, status: "applied", version: this.records.get(c.id)!.version };
    }
    if (!c.data || !this.vehicles.has(c.data.vehicleId))
      return { ...base, status: "rejected", reason: "unknown_vehicle" };
    this.write(c.id, c.data);
    return { ...base, status: "applied", version: this.records.get(c.id)!.version };
  }
}

const ids = (prefix: string) => {
  let n = 0;
  return () => `00000000-0000-4000-8${prefix}-${String(++n).padStart(12, "0")}`;
};

function phone(
  server: FakeServer,
  opts: {
    user?: () => string | null;
    onServer?: (id: string) => boolean;
    prefix?: string;
    storage?: ReturnType<typeof createMemorySyncStorage>;
  } = {},
) {
  const storage = opts.storage ?? createMemorySyncStorage();
  const store = createServiceNotes({
    api: server.api,
    storage,
    userId: opts.user ?? (() => "user-1"),
    vehicleOnServer: opts.onServer ?? (() => true),
    now: () => 100,
    newId: ids(opts.prefix ?? "000"),
  });
  return { store, storage };
}

describe("service notes", () => {
  it("checks what the user typed", () => {
    expect(normalizeInput(OIL)).toEqual({
      ok: true,
      value: { date: "2026-11-02", odometerKm: 152_300, title: "Тос солих", notes: null, costMnt: 180_000 },
    });
    expect(normalizeInput({ ...OIL, title: "  " })).toEqual({ ok: false, field: "title" });
    expect(normalizeInput({ ...OIL, date: "2026-13-40" })).toEqual({ ok: false, field: "date" });
    expect(normalizeInput({ ...OIL, odometerKm: -1 })).toEqual({ ok: false, field: "odometerKm" });
    expect(normalizeInput({ ...OIL, costMnt: 1.5 })).toEqual({ ok: false, field: "costMnt" });
    expect(normalizeInput({ ...OIL, notes: "x".repeat(4001) })).toEqual({ ok: false, field: "notes" });
  });

  it("keeps notes on the phone, newest date first, across restarts", async () => {
    const server = new FakeServer();
    const a = phone(server, { user: () => null });
    await a.store.getState().add(CAR, OIL);
    await a.store.getState().add(CAR, { ...OIL, date: "2026-12-01", title: "Дугуй" });
    expect(a.store.getState().notes.map((n) => n.title)).toEqual(["Дугуй", "Тос солих"]);
    const b = phone(server, { storage: a.storage, user: () => null });
    await b.store.getState().hydrate();
    expect(b.store.getState().notes.map((n) => n.title)).toEqual(["Дугуй", "Тос солих"]);
    expect(b.store.getState().pendingIds).toHaveLength(2);
  });

  it("syncs notes to another phone, with edits and deletes", async () => {
    const server = new FakeServer();
    const a = phone(server);
    const b = phone(server, { prefix: "111" });
    const added = await a.store.getState().add(CAR, OIL);
    if (!added.ok) throw new Error("not added");
    await a.store.getState().sync();
    expect(a.store.getState()).toMatchObject({ status: "idle", pendingIds: [] });

    await b.store.getState().sync();
    expect(b.store.getState().notes[0]).toMatchObject({ id: added.id, title: "Тос солих", costMnt: 180_000 });

    await b.store.getState().update(added.id, { ...OIL, costMnt: 200_000 });
    await b.store.getState().sync();
    await a.store.getState().sync();
    expect(a.store.getState().notes[0]?.costMnt).toBe(200_000);

    await a.store.getState().remove(added.id);
    await a.store.getState().sync();
    await b.store.getState().sync();
    expect(b.store.getState().notes).toEqual([]);
    expect(server.records.get(added.id)?.data).toBeNull();
  });

  it("wipes notes from this device at web sign-out and gets the account's back at sign-in", async () => {
    const server = new FakeServer();
    let user: string | null = "user-1";
    const a = phone(server, { user: () => user });
    const synced = await a.store.getState().add(CAR, OIL);
    if (!synced.ok) throw new Error("not added");
    await a.store.getState().sync();
    const local = await a.store.getState().add(CAR, { ...OIL, title: "Дугуй солих" });
    if (!local.ok) throw new Error("not added");
    expect(a.store.getState().pendingIds).toEqual([local.id]);
    const pushesBefore = server.pushes.length;

    user = null;
    await a.store.getState().wipe();
    expect(a.store.getState()).toMatchObject({ notes: [], pendingIds: [], status: "signed_out" });
    const saved = a.storage.value ?? "";
    expect(saved).not.toContain("Тос солих");
    expect(saved).not.toContain("Дугуй солих");
    expect(JSON.parse(saved)).toMatchObject({ userId: null, cursor: "0", notes: [], dirty: [], deleted: {} });
    expect(server.pushes).toHaveLength(pushesBefore);

    user = "user-1";
    await a.store.getState().sync();
    expect(a.store.getState().notes.map((n) => n.id)).toEqual([synced.id]);
    expect(server.pushes.flat().some((c) => c.deleted)).toBe(false);
  });

  it("lets the server win when a note was edited in two places, and says so", async () => {
    const server = new FakeServer();
    const a = phone(server);
    const b = phone(server, { prefix: "111" });
    const added = await a.store.getState().add(CAR, OIL);
    if (!added.ok) throw new Error("not added");
    await a.store.getState().sync();
    await b.store.getState().sync();
    await a.store.getState().update(added.id, { ...OIL, title: "A" });
    await b.store.getState().update(added.id, { ...OIL, title: "B" });
    await a.store.getState().sync();
    await b.store.getState().sync();
    expect(b.store.getState().notes[0]?.title).toBe("A");
    expect(b.store.getState().notices).toEqual(["overwritten"]);
    expect(b.store.getState().pendingIds).toEqual([]);
  });

  it("waits for the vehicle and drops a vehicle's notes with it", async () => {
    const server = new FakeServer();
    let onServer = false;
    const a = phone(server, { onServer: () => onServer });
    await a.store.getState().add(CAR, OIL);
    await a.store.getState().sync();
    expect(server.pushes).toEqual([]);
    onServer = true;
    await a.store.getState().sync();
    expect(server.records.size).toBe(1);

    await a.store.getState().add(CAR, { ...OIL, title: "Never sent" });
    await a.store.getState().removeForVehicle(CAR);
    expect(a.store.getState().notes).toEqual([]);
    await a.store.getState().sync();
    // Only the note that was on the server is deleted there.
    expect(server.pushes.at(-1)?.map((c) => c.deleted)).toEqual([true]);
    expect(a.store.getState().pendingIds).toEqual([]);
  });

  it("does nothing signed out or for another account, and reports network errors", async () => {
    const server = new FakeServer();
    let user: string | null = null;
    const a = phone(server, { user: () => user });
    await a.store.getState().add(CAR, OIL);
    await a.store.getState().sync();
    expect(a.store.getState().status).toBe("signed_out");
    user = "user-1";
    await a.store.getState().sync();
    user = "user-2";
    await a.store.getState().sync();
    expect(a.store.getState().status).toBe("other_account");
    user = "user-1";
    server.offline = true;
    await a.store.getState().sync();
    expect(a.store.getState()).toMatchObject({ status: "error", error: "network" });
  });
});
