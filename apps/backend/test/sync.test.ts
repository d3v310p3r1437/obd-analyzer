import { describe, expect, it } from "vitest";
import type { PushChange } from "../src/sync/sync-service.js";
import { PHONE_A, PHONE_B, createTestApp, errorCode, login, uuid } from "./helpers.js";

const VIN = "JTDKB20U093123456";
const pull = { cursor: "0", limit: 100 };

function change(c: Partial<PushChange> & Pick<PushChange, "kind" | "id">): PushChange {
  return { baseVersion: null, deleted: false, ...c };
}

const note = (vehicleId: string, title = "Oil change") => ({
  vehicleId,
  date: "2026-03-01",
  title,
  odometerKm: 120_000,
});

describe("sync", () => {
  it("pushes new records with client ids and pulls them back with versions", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    // Order inside a push does not matter: the vehicle is applied before the note that points at it.
    const { results } = await app.services.sync.push(userId, [
      change({ kind: "serviceNote", id: uuid(2), data: note(uuid(1)) }),
      change({ kind: "vehicle", id: uuid(1), data: { name: "Prius", vin: VIN } }),
    ]);
    expect(results).toEqual([
      { kind: "serviceNote", id: uuid(2), status: "applied", version: 1 },
      { kind: "vehicle", id: uuid(1), status: "applied", version: 1 },
    ]);

    const page = await app.services.sync.pull(userId, pull);
    expect(page.changes.map((c) => [c.kind, c.id, c.version])).toEqual([
      ["vehicle", uuid(1), 1],
      ["serviceNote", uuid(2), 1],
    ]);
    expect(page.hasMore).toBe(false);
    const text = JSON.stringify(page);
    expect(text).not.toContain(VIN);
    expect(text).not.toContain("vinHash");

    // Nothing new after the cursor.
    expect((await app.services.sync.pull(userId, { cursor: page.cursor, limit: 100 })).changes).toEqual([]);
  });

  it("returns a conflict with the server copy instead of overwriting a newer version", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    await app.services.sync.push(userId, [change({ kind: "vehicle", id: uuid(1), data: { name: "v1" } })]);
    // Device 1 updates from version 1.
    const d1 = await app.services.sync.push(userId, [
      change({ kind: "vehicle", id: uuid(1), baseVersion: 1, data: { name: "from device 1" } }),
    ]);
    expect(d1.results[0]).toMatchObject({ status: "applied", version: 2 });
    // Device 2 still has version 1.
    const d2 = await app.services.sync.push(userId, [
      change({ kind: "vehicle", id: uuid(1), baseVersion: 1, data: { name: "from device 2" } }),
    ]);
    expect(d2.results[0]).toMatchObject({
      status: "conflict",
      reason: "version_mismatch",
      current: { version: 2, data: { name: "from device 1" } },
    });
    expect((await app.services.vehicles.get(userId, uuid(1))).name).toBe("from device 1");

    // Creating an id that already exists is a conflict too.
    const dup = await app.services.sync.push(userId, [
      change({ kind: "vehicle", id: uuid(1), data: { name: "other" } }),
    ]);
    expect(dup.results[0]).toMatchObject({ status: "conflict", reason: "already_exists" });
  });

  it("is idempotent: re-pushing the same change is a no-op", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    const changes = [
      change({ kind: "vehicle", id: uuid(1), data: { name: "Prius" } }),
      change({ kind: "serviceNote", id: uuid(2), data: note(uuid(1)) }),
    ];
    await app.services.sync.push(userId, changes);
    const before = await app.services.sync.pull(userId, pull);
    const again = await app.services.sync.push(userId, changes);
    expect(again.results.map((r) => r.status)).toEqual(["unchanged", "unchanged"]);
    const after = await app.services.sync.pull(userId, pull);
    expect(after).toEqual(before);
  });

  it("deletes leave tombstones that other devices pull", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    await app.services.sync.push(userId, [change({ kind: "vehicle", id: uuid(1), data: { name: "Prius" } })]);
    const { cursor } = await app.services.sync.pull(userId, pull);

    const del = await app.services.sync.push(userId, [
      change({ kind: "vehicle", id: uuid(1), baseVersion: 1, deleted: true }),
    ]);
    expect(del.results[0]).toMatchObject({ status: "applied", version: 2 });
    const page = await app.services.sync.pull(userId, { cursor, limit: 100 });
    expect(page.changes).toEqual([
      expect.objectContaining({ kind: "vehicle", id: uuid(1), version: 2, deleted: true, data: null }),
    ]);
    // A repeated delete is idempotent; a stale update after the delete is a conflict.
    const again = await app.services.sync.push(userId, [
      change({ kind: "vehicle", id: uuid(1), baseVersion: 1, deleted: true }),
    ]);
    expect(again.results[0]).toMatchObject({ status: "unchanged" });
    const stale = await app.services.sync.push(userId, [
      change({ kind: "vehicle", id: uuid(1), baseVersion: 1, data: { name: "edited offline" } }),
    ]);
    expect(stale.results[0]).toMatchObject({ status: "conflict", current: { deleted: true, data: null } });
    // Deleting something that never existed is reported, not invented.
    const missing = await app.services.sync.push(userId, [
      change({ kind: "report", id: uuid(9), baseVersion: 3, deleted: true }),
    ]);
    expect(missing.results[0]).toMatchObject({ status: "conflict", reason: "not_found", current: null });
  });

  it("pages through changes with the cursor", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    await app.services.sync.push(
      userId,
      [1, 2, 3, 4, 5].map((n) => change({ kind: "vehicle", id: uuid(n), data: { name: `car ${n}` } })),
    );
    const first = await app.services.sync.pull(userId, { cursor: "0", limit: 2 });
    expect(first.changes).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    const second = await app.services.sync.pull(userId, { cursor: first.cursor, limit: 2 });
    const third = await app.services.sync.pull(userId, { cursor: second.cursor, limit: 2 });
    expect(third.hasMore).toBe(false);
    const ids = [...first.changes, ...second.changes, ...third.changes].map((c) => c.id);
    expect(ids).toEqual([1, 2, 3, 4, 5].map(uuid));
  });

  it("rejects invalid data and references to vehicles the user does not have", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    const { results } = await app.services.sync.push(userId, [
      change({ kind: "vehicle", id: uuid(1), data: { name: 42 } }),
      change({ kind: "serviceNote", id: uuid(2), data: note(uuid(3)) }),
    ]);
    expect(results).toEqual([
      { kind: "vehicle", id: uuid(1), status: "rejected", reason: "invalid_data" },
      { kind: "serviceNote", id: uuid(2), status: "rejected", reason: "unknown_vehicle" },
    ]);
    expect(await errorCode(app.services.sync.push(userId, [change({ kind: "vehicle", id: uuid(1) })]))).toBe(
      "400 missing_data",
    );
    expect(
      await errorCode(
        app.services.sync.push(userId, [
          change({ kind: "vehicle", id: uuid(1), data: {} }),
          change({ kind: "vehicle", id: uuid(1), data: {} }),
        ]),
      ),
    ).toBe("400 duplicate_change");
  });

  it("masks VINs and chassis numbers in vehicle names and service notes", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    const { results } = await app.services.sync.push(userId, [
      change({ kind: "vehicle", id: uuid(1), data: { name: `Car ${VIN.toLowerCase()}` } }),
      change({
        kind: "serviceNote",
        id: uuid(2),
        data: { ...note(uuid(1), `Oil ${VIN}`), notes: "frame zvw30-1234567 checked" },
      }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["applied", "applied"]);
    const text = JSON.stringify(await app.services.sync.pull(userId, pull));
    expect(text.toUpperCase()).not.toContain(VIN);
    expect(text).not.toContain("1234567");
    expect(text).toContain("Oil ***********123456");
    expect(text).toContain("frame *******234567 checked");
  });

  it("is strictly per user", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const b = await login(app, PHONE_B);
    await app.services.sync.push(a.userId, [
      change({ kind: "vehicle", id: uuid(1), data: { name: "A's car" } }),
      change({ kind: "serviceNote", id: uuid(2), data: note(uuid(1)) }),
    ]);

    // B sees nothing of A's.
    expect((await app.services.sync.pull(b.userId, pull)).changes).toEqual([]);
    // B cannot update or delete A's records by id: for B they do not exist.
    const res = await app.services.sync.push(b.userId, [
      change({ kind: "vehicle", id: uuid(1), baseVersion: 1, data: { name: "stolen" } }),
      change({ kind: "serviceNote", id: uuid(2), baseVersion: 1, deleted: true }),
    ]);
    expect(res.results.map((r) => r.status)).toEqual(["conflict", "conflict"]);
    // B cannot attach a note to A's vehicle.
    const attach = await app.services.sync.push(b.userId, [
      change({ kind: "serviceNote", id: uuid(3), data: note(uuid(1)) }),
    ]);
    expect(attach.results[0]).toMatchObject({ status: "rejected", reason: "unknown_vehicle" });

    const aPull = await app.services.sync.pull(a.userId, pull);
    expect(aPull.changes.map((c) => c.version)).toEqual([1, 1]);
    expect((await app.services.vehicles.get(a.userId, uuid(1))).name).toBe("A's car");
  });

  it("validates the push body through the API layer", async () => {
    const app = createTestApp();
    const { tokens } = await login(app, PHONE_A);
    const auth = await app.api.authenticate(`Bearer ${tokens.accessToken}`);
    expect(
      await errorCode(app.api.push(auth, { changes: [{ kind: "user", id: uuid(1), baseVersion: null }] })),
    ).toBe("400 invalid_request");
    expect(await errorCode(app.api.pull(auth, { cursor: "-1" }))).toBe("400 invalid_request");
    const ok = await app.api.push(auth, {
      changes: [{ kind: "vehicle", id: uuid(1).toUpperCase(), baseVersion: null, data: { name: "x" } }],
    });
    expect(ok.results[0]).toMatchObject({ id: uuid(1), status: "applied" });
    expect((await app.api.pull(auth, { limit: "10" })).changes).toHaveLength(1);
  });
});
