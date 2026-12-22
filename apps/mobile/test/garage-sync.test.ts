import { maskVin } from "@obda/core";
import { describe, expect, it } from "vitest";
import type { PushChangeBody, SyncApi } from "../src/api/endpoints";
import { ApiError } from "../src/api/http";
import type { PushResult, SyncRecord } from "../src/api/schemas";
import { createGarageSync } from "../src/garage-sync/garage-sync";
import { type SyncBase, mergeRemote, pushChangeFor, shareableVin } from "../src/garage-sync/model";
import { createMemorySyncStorage } from "../src/garage-sync/sqlite-storage";
import { type Vehicle, createGarageStore, newVehicleId } from "../src/store/garage";

const VIN = "1D4GP00R55B123456";
const VIN2 = "JTDKB20U093123999";

/** Minimal in-memory copy of the backend's sync rules (apps/backend/src/sync). */
class FakeServer {
  records = new Map<
    string,
    { version: number; seq: number; deleted: boolean; name: string | null; vin: string | null }
  >();
  seq = 0;
  offline = false;
  pushes: PushChangeBody[][] = [];

  view(id: string): SyncRecord {
    const r = this.records.get(id);
    if (!r) throw new Error("missing");
    return {
      kind: "vehicle",
      id,
      version: r.version,
      createdAt: 1,
      updatedAt: 2,
      deleted: r.deleted,
      data: r.deleted ? null : { name: r.name, vinMasked: r.vin === null ? null : maskVin(r.vin) },
    };
  }

  /** A change made elsewhere (another phone, the claim screen). */
  write(id: string, change: { name?: string | null; vin?: string | null; deleted?: boolean }) {
    const cur = this.records.get(id);
    this.records.set(id, {
      version: (cur?.version ?? 0) + 1,
      seq: ++this.seq,
      deleted: change.deleted ?? false,
      name: change.name !== undefined ? change.name : (cur?.name ?? null),
      vin: change.vin !== undefined ? change.vin : (cur?.vin ?? null),
    });
  }

  api: SyncApi = {
    pull: (cursor, limit) => {
      if (this.offline) return Promise.reject(new ApiError("network"));
      const after = Number(cursor);
      const all = [...this.records.entries()]
        .filter(([, r]) => r.seq > after)
        .sort((a, b) => a[1].seq - b[1].seq);
      const page = all.slice(0, limit);
      const last = page.at(-1);
      return Promise.resolve({
        changes: page.map(([id]) => this.view(id)),
        cursor: String(last ? last[1].seq : after),
        hasMore: all.length > limit,
      });
    },
    push: (changes) => {
      if (this.offline) return Promise.reject(new ApiError("network"));
      // The garage sync sends vehicles only.
      const vehicles = changes.filter((c): c is PushChangeBody => c.kind === "vehicle");
      this.pushes.push(vehicles);
      return Promise.resolve(vehicles.map((c) => this.apply(c)));
    },
  };

  private apply(c: PushChangeBody): PushResult {
    const cur = this.records.get(c.id);
    const conflict = (reason: string): PushResult => ({
      kind: "vehicle",
      id: c.id,
      status: "conflict",
      reason,
      current: cur ? this.view(c.id) : null,
    });
    if (c.deleted) {
      if (!cur) return conflict("not_found");
      if (cur.deleted) return { kind: "vehicle", id: c.id, status: "unchanged", version: cur.version };
      if (c.baseVersion !== cur.version) return conflict("version_mismatch");
      this.write(c.id, { deleted: true });
      return { kind: "vehicle", id: c.id, status: "applied", version: cur.version + 1 };
    }
    const vin = c.data?.vin;
    if (
      typeof vin === "string" &&
      [...this.records.entries()].some(([id, r]) => id !== c.id && !r.deleted && r.vin === vin)
    ) {
      return { kind: "vehicle", id: c.id, status: "conflict", reason: "duplicate_vin", current: null };
    }
    if (cur && c.baseVersion === null) return conflict("already_exists");
    if (!cur && c.baseVersion !== null) return conflict("not_found");
    if (cur && c.baseVersion !== cur.version) return conflict("version_mismatch");
    this.write(c.id, {
      ...(c.data?.name !== undefined ? { name: c.data.name } : {}),
      ...(c.data?.vin !== undefined ? { vin: c.data.vin } : {}),
    });
    return { kind: "vehicle", id: c.id, status: "applied", version: this.records.get(c.id)?.version ?? 0 };
  }
}

function setup(opts: { user?: string | null; saved?: string | null; server?: FakeServer } = {}) {
  const server = opts.server ?? new FakeServer();
  const garage = createGarageStore();
  const storage = createMemorySyncStorage(opts.saved ?? null);
  let user: string | null = opts.user === undefined ? "u1" : opts.user;
  const sync = createGarageSync({
    api: server.api,
    garage,
    storage,
    userId: () => user,
    now: () => 1_800_000_000_000,
  });
  return {
    server,
    garage,
    storage,
    sync,
    setUser: (u: string | null) => {
      user = u;
    },
    vehicle: (id: string) => garage.getState().vehicles.find((v) => v.id === id),
  };
}

const vehicle = (over: Partial<Vehicle> = {}): Vehicle => ({
  id: newVehicleId(),
  name: "Приус",
  vin: VIN,
  vinMasked: maskVin(VIN),
  shareVin: null,
  ...over,
});

describe("vehicle ids and names", () => {
  it("makes v4 UUIDs the server accepts", () => {
    const id = newVehicleId(() => new Uint8Array(16).fill(0xff));
    expect(id).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(newVehicleId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newVehicleId()).not.toBe(newVehicleId());
  });

  it("accepts only VINs and chassis numbers the server accepts", () => {
    expect(shareableVin(" 1d4gp00r55b123456 ")).toBe(VIN);
    expect(shareableVin("ZVW30-1234567")).toBe("ZVW30-1234567");
    expect(shareableVin("ab")).toBeNull();
    expect(shareableVin(null)).toBeNull();
  });
});

describe("push rules", () => {
  const base: SyncBase = { version: 3, name: "Приус", vinMasked: null, vinShared: false };

  it("never sends the VIN without the user's opt-in", () => {
    const v = vehicle();
    expect(pushChangeFor(v, null)).toEqual({
      kind: "vehicle",
      id: v.id,
      baseVersion: null,
      deleted: false,
      data: { name: "Приус" },
    });
    expect(pushChangeFor({ ...v, shareVin: false }, base)).toBeNull();
    expect(pushChangeFor({ ...v, shareVin: true }, base)?.data).toEqual({ vin: VIN });
    expect(pushChangeFor({ ...v, shareVin: true }, { ...base, vinShared: true })).toBeNull();
  });

  it("sends only changed fields and clears the server VIN on opt-out", () => {
    const v = vehicle({ name: "Шинэ нэр", vin: null, shareVin: false });
    expect(pushChangeFor(v, { ...base, vinMasked: "***********123456" })?.data).toEqual({
      name: "Шинэ нэр",
      vin: null,
    });
    expect(pushChangeFor({ ...v, name: "Приус", shareVin: null }, { ...base, vinMasked: "***" })).toBeNull();
  });
});

describe("merge rules", () => {
  const rec = (id: string, version: number, data: unknown, deleted = false): SyncRecord => ({
    kind: "vehicle",
    id,
    version,
    createdAt: 1,
    updatedAt: 2,
    deleted,
    data,
  });

  it("takes server renames, keeps local ones, and lets the server win when both renamed", () => {
    const base: SyncBase = { version: 1, name: "A", vinMasked: null, vinShared: false };
    const v = vehicle({ name: "A", vin: null, vinMasked: null });
    expect(mergeRemote(v, base, rec(v.id, 2, { name: "B", vinMasked: null })).vehicle?.name).toBe("B");
    const local = { ...v, name: "L" };
    expect(mergeRemote(local, base, rec(v.id, 2, { name: "A", vinMasked: null })).vehicle?.name).toBe("L");
    const both = mergeRemote(local, base, rec(v.id, 2, { name: "S", vinMasked: null }));
    expect(both.vehicle?.name).toBe("S");
    expect(both.notices).toEqual(["name_conflict"]);
    expect(both.base?.version).toBe(2);
  });

  it("removes a vehicle deleted on the server, telling the user when it had local edits", () => {
    const base: SyncBase = { version: 1, name: "A", vinMasked: null, vinShared: false };
    const v = vehicle({ name: "A", vin: null });
    expect(mergeRemote(v, base, rec(v.id, 2, null, true))).toEqual({
      vehicle: null,
      base: null,
      notices: [],
    });
    expect(mergeRemote({ ...v, name: "edited" }, base, rec(v.id, 2, null, true)).notices).toEqual([
      "deleted_remotely",
    ]);
  });

  it("keeps a local delete when the server changed the vehicle", () => {
    const base: SyncBase = { version: 1, name: "A", vinMasked: null, vinShared: false };
    const r = mergeRemote(null, base, rec(newVehicleId(), 2, { name: "B", vinMasked: null }));
    expect(r.vehicle).toBeNull();
    expect(r.base?.version).toBe(2);
  });

  it("ignores its own write coming back but learns the server's VIN mask", () => {
    const base: SyncBase = { version: 4, name: "A", vinMasked: null, vinShared: false };
    const v = vehicle({ name: "A", vin: null, vinMasked: null });
    const r = mergeRemote(v, base, rec(v.id, 4, { name: "A", vinMasked: "****123456" }));
    expect(r.notices).toEqual([]);
    expect(r.vehicle?.vinMasked).toBe("****123456");
    expect(r.base).toEqual({ ...base, vinMasked: "****123456" });
  });

  it("stops sharing when the VIN changed on another device", () => {
    const base: SyncBase = { version: 1, name: "A", vinMasked: maskVin(VIN), vinShared: true };
    const v = vehicle({ name: "A", shareVin: true });
    const r = mergeRemote(v, base, rec(v.id, 2, { name: "A", vinMasked: maskVin(VIN2) }));
    expect(r.vehicle?.shareVin).toBeNull();
    expect(r.vehicle?.vinMasked).toBe(maskVin(VIN));
    expect(r.notices).toEqual(["vin_changed_remotely"]);
    expect(r.base?.vinShared).toBe(false);
  });

  it("refuses malformed server data", () => {
    const v = vehicle();
    expect(mergeRemote(v, null, rec(v.id, 1, { name: 5 })).notices).toEqual(["rejected"]);
  });
});

describe("garage sync", () => {
  it("pushes local vehicles without the VIN and pulls the server's", async () => {
    const t = setup();
    const remoteId = newVehicleId();
    t.server.write(remoteId, { name: "Ланд круйзер", vin: VIN2 });
    const localId = t.garage.getState().addVehicle({ vin: VIN, name: "Приус" });
    await t.sync.getState().sync();

    expect(t.sync.getState()).toMatchObject({
      status: "idle",
      pendingIds: [],
      lastSyncedAt: 1_800_000_000_000,
    });
    expect(t.server.records.get(localId)).toMatchObject({ name: "Приус", vin: null, version: 1 });
    expect(t.vehicle(remoteId)).toEqual({
      id: remoteId,
      name: "Ланд круйзер",
      vin: null,
      vinMasked: maskVin(VIN2),
      shareVin: null,
    });
    // The full VIN never left the phone.
    expect(JSON.stringify(t.server.pushes)).not.toContain(VIN);
    // A second sync has nothing to do.
    await t.sync.getState().sync();
    expect(t.server.pushes).toHaveLength(1);
  });

  it("sends the VIN only after opt-in, and clears it on opt-out", async () => {
    const t = setup();
    const id = t.garage.getState().addVehicle({ vin: VIN, name: "Приус" });
    await t.sync.getState().sync();
    t.garage.getState().setShareVin(id, true);
    await t.sync.getState().sync();
    expect(t.server.records.get(id)?.vin).toBe(VIN);
    t.garage.getState().setShareVin(id, false);
    await t.sync.getState().sync();
    expect(t.server.records.get(id)?.vin).toBeNull();
    await t.sync.getState().sync();
    expect(t.sync.getState().notices).toEqual([]);
  });

  it("merges a rename made elsewhere with a stale local edit (server wins, user told)", async () => {
    const t = setup();
    const id = t.garage.getState().addVehicle({ vin: null, name: "A" });
    await t.sync.getState().sync();
    t.server.write(id, { name: "Server" });
    t.garage.getState().renameVehicle(id, "Local");
    // Push first would be stale: the engine pulls first, so this is a three-way merge.
    await t.sync.getState().sync();
    expect(t.vehicle(id)?.name).toBe("Server");
    expect(t.sync.getState().notices).toEqual([{ code: "name_conflict", vehicleId: id }]);
    expect(t.sync.getState().pendingIds).toEqual([]);
    t.sync.getState().dismissNotices();
    expect(t.sync.getState().notices).toEqual([]);
  });

  it("retries a push that met a newer version and keeps the local field", async () => {
    const t = setup();
    const id = t.garage.getState().addVehicle({ vin: VIN, name: "A" });
    await t.sync.getState().sync();
    t.garage.getState().renameVehicle(id, "Local");
    // Another phone changes the VIN between this phone's pull and push.
    const push = t.server.api.push;
    let first = true;
    t.server.api.push = (changes) => {
      if (first) {
        first = false;
        t.server.write(id, { vin: VIN2 });
      }
      return push(changes);
    };
    await t.sync.getState().sync();
    expect(t.server.records.get(id)).toMatchObject({ name: "Local", vin: VIN2 });
    expect(t.vehicle(id)).toMatchObject({ name: "Local", vinMasked: maskVin(VIN) });
    expect(t.sync.getState().pendingIds).toEqual([]);
  });

  it("deletes both ways", async () => {
    const t = setup();
    const a = t.garage.getState().addVehicle({ vin: null, name: "A" });
    const b = t.garage.getState().addVehicle({ vin: null, name: "B" });
    await t.sync.getState().sync();
    t.garage.getState().removeVehicle(a);
    t.server.write(b, { deleted: true });
    await t.sync.getState().sync();
    expect(t.server.records.get(a)?.deleted).toBe(true);
    expect(t.vehicle(b)).toBeUndefined();
    expect(t.garage.getState().vehicles).toEqual([]);
    expect(t.sync.getState().pendingIds).toEqual([]);
  });

  it("turns VIN sharing off when another vehicle in the account has the VIN", async () => {
    const t = setup();
    t.server.write(newVehicleId(), { name: "Other", vin: VIN });
    const id = t.garage.getState().addVehicle({ vin: VIN, name: "Mine" });
    t.garage.getState().setShareVin(id, true);
    await t.sync.getState().sync();
    expect(t.sync.getState().notices).toContainEqual({ code: "duplicate_vin", vehicleId: id });
    expect(t.vehicle(id)?.shareVin).toBeNull();
    expect(t.server.records.get(id)).toMatchObject({ name: "Mine", vin: null });
  });

  it("works offline: changes wait, are saved, and go out later", async () => {
    const t = setup();
    t.server.offline = true;
    const id = t.garage.getState().addVehicle({ vin: VIN, name: "Offline" });
    await t.sync.getState().persist();
    await t.sync.getState().sync();
    expect(t.sync.getState()).toMatchObject({ status: "error", error: "network", pendingIds: [id] });

    // App restart: a new garage restores the saved one, including the VIN kept on the phone.
    const restarted = setup({ saved: t.storage.value, server: t.server });
    await restarted.sync.getState().hydrate();
    expect(restarted.vehicle(id)).toMatchObject({ name: "Offline", vin: VIN });
    t.server.offline = false;
    await restarted.sync.getState().sync();
    expect(t.server.records.get(id)?.name).toBe("Offline");
    expect(restarted.sync.getState().pendingIds).toEqual([]);
  });

  it("does nothing signed out and keeps the garage for its account only", async () => {
    const t = setup({ user: null });
    const local = t.garage.getState().addVehicle({ vin: null, name: "Local" });
    await t.sync.getState().sync();
    expect(t.sync.getState().status).toBe("signed_out");
    expect(t.server.pushes).toEqual([]);

    t.setUser("u1");
    await t.sync.getState().sync();
    expect(t.server.records.has(local)).toBe(true);

    // Another account on this phone: nothing is pulled or pushed until the user chooses.
    const other = new FakeServer();
    const t2 = setup({ user: "u2", saved: t.storage.value, server: other });
    const onlyHere = t2.garage.getState().addVehicle({ vin: null, name: "New" });
    await t2.sync.getState().sync();
    expect(t2.sync.getState().status).toBe("other_account");
    expect(other.pushes).toEqual([]);
    await t2.sync.getState().useWithThisAccount();
    expect(t2.garage.getState().vehicles.map((v) => v.id)).toEqual([onlyHere]);
    expect(other.records.has(onlyHere)).toBe(true);
    expect(other.records.has(local)).toBe(false);
  });

  it("wipes the garage from this device without telling the server, and gets it back at sign-in", async () => {
    const t = setup();
    const synced = t.garage.getState().addVehicle({ vin: VIN, name: "Приус" });
    await t.sync.getState().sync();
    const notYet = t.garage.getState().addVehicle({ vin: VIN2, name: "Шинэ" });
    await t.sync.getState().persist();
    expect(t.sync.getState().pendingIds).toEqual([notYet]);
    const pushesBefore = t.server.pushes.length;

    t.setUser(null);
    await t.sync.getState().wipe();
    expect(t.garage.getState().vehicles).toEqual([]);
    expect(t.sync.getState()).toMatchObject({ status: "signed_out", pendingIds: [], lastSyncedAt: null });
    const saved = t.storage.value ?? "";
    expect(saved).not.toContain(VIN);
    expect(saved).not.toContain(VIN2);
    expect(saved).not.toContain("Приус");
    expect(JSON.parse(saved)).toMatchObject({ userId: null, cursor: "0", vehicles: [], bases: {} });
    expect(t.server.pushes).toHaveLength(pushesBefore); // nothing was deleted in the account
    expect(t.server.records.get(synced)?.deleted).toBe(false);

    // A restart reads the empty garage; the next person's sign-in is not bound to the old account.
    const t2 = setup({ user: "u2", saved, server: new FakeServer() });
    await t2.sync.getState().sync();
    expect(t2.sync.getState().status).toBe("idle");
    expect(t2.garage.getState().vehicles).toEqual([]);

    // The same account signing in again pulls back what was synced (the unsynced vehicle is gone).
    t.setUser("u1");
    await t.sync.getState().sync();
    expect(t.garage.getState().vehicles.map((v) => v.id)).toEqual([synced]);
    expect(t.server.records.has(notYet)).toBe(false);
    expect(t.server.pushes.flat().some((c) => c.deleted)).toBe(false);
  });

  it("ignores a corrupt saved garage and keeps vehicles added before it was read", async () => {
    const t = setup({ saved: "{not json" });
    const id = t.garage.getState().addVehicle({ vin: null, name: "A" });
    await t.sync.getState().hydrate();
    expect(t.garage.getState().vehicles.map((v) => v.id)).toEqual([id]);
    await t.sync.getState().persist();
    expect(JSON.parse(t.storage.value ?? "{}")).toMatchObject({ v: 1, vehicles: [{ id, name: "A" }] });
  });
});
