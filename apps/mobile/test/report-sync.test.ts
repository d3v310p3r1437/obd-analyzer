import { describe, expect, it } from "vitest";
import type { PushChangeBody, ReportPushChange, ServiceNotePushChange, SyncApi } from "../src/api/endpoints";
import { ApiError } from "../src/api/http";
import type { PushResult, SyncRecord } from "../src/api/schemas";
import { createMemorySyncStorage } from "../src/garage-sync/sqlite-storage";
import { createReportHistory } from "../src/report/history";
import type { ReportModel } from "../src/report/report-model";
import {
  type VehicleOnServer,
  createReportSync,
  reportSyncInput,
  savedFromRecord,
} from "../src/report/report-sync";

const VIN = "1D4GP00R55B123456";
const VEHICLE = "00000000-0000-4000-8000-0000000000aa";

const model = (name: string, extra: Partial<ReportModel> = {}): ReportModel => ({
  generatedAt: 1_700_000_000_000,
  vehicleName: name,
  vin: { full: VIN, masked: "***********123456" },
  adapter: "ELM327 v2.2",
  protocol: "ISO 15765-4",
  summary: { totalCodes: 1, worstSeverity: 2, mil: true, reportedDtcCount: 1 },
  sections: [],
  details: {},
  freezeFrames: [],
  readiness: null,
  recentClear: { verdict: "unknown", reasons: [], heuristic: true, note: "battery_disconnect_also_resets" },
  prePurchase: null,
  ...extra,
});

/** Minimal in-memory copy of the backend's report sync rules (apps/backend/src/sync). */
class FakeServer {
  records = new Map<string, { version: number; seq: number; createdAt: number; data: unknown | null }>();
  seq = 0;
  offline = false;
  vehicles = new Set<string>([VEHICLE]);
  pushes: (PushChangeBody | ReportPushChange | ServiceNotePushChange)[][] = [];

  view(id: string): SyncRecord {
    const r = this.records.get(id);
    if (!r) throw new Error("missing");
    return {
      kind: "report",
      id,
      version: r.version,
      createdAt: r.createdAt,
      updatedAt: r.createdAt,
      deleted: r.data === null,
      data: r.data,
    };
  }

  write(id: string, data: unknown | null) {
    const cur = this.records.get(id);
    this.records.set(id, {
      version: (cur?.version ?? 0) + 1,
      seq: ++this.seq,
      createdAt: cur?.createdAt ?? 5_000,
      data,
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
      // A vehicle record too: the report sync must skip it.
      const vehicle: SyncRecord = {
        kind: "vehicle",
        id: VEHICLE,
        version: 1,
        createdAt: 1,
        updatedAt: 1,
        deleted: false,
        data: { name: "Car", vinMasked: null },
      };
      return Promise.resolve({
        changes: [...(after === 0 ? [vehicle] : []), ...page.map(([id]) => this.view(id))],
        cursor: String(last ? last[1].seq : after),
        hasMore: all.length > limit,
      });
    },
    push: (changes) => {
      if (this.offline) return Promise.reject(new ApiError("network"));
      this.pushes.push(changes);
      return Promise.resolve(changes.map((c) => this.apply(c)));
    },
  };

  private apply(c: PushChangeBody | ReportPushChange | ServiceNotePushChange): PushResult {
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
      if (!cur || cur.data === null) return { ...base, status: "unchanged", version: cur?.version ?? 1 };
      this.write(c.id, null);
      return { ...base, status: "applied", version: this.records.get(c.id)!.version };
    }
    const data = c.data as { vehicleId: string | null } | undefined;
    if (data?.vehicleId && !this.vehicles.has(data.vehicleId))
      return { ...base, status: "rejected", reason: "unknown_vehicle" };
    this.write(c.id, c.data ?? null);
    return { ...base, status: "applied", version: this.records.get(c.id)!.version };
  }
}

const ids = () => {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
};

function phone(
  server: FakeServer,
  opts: {
    user?: () => string | null;
    enabled?: () => boolean;
    vehicle?: (id: string | null) => VehicleOnServer;
  } = {},
) {
  const historyStorage = createMemorySyncStorage();
  const history = createReportHistory({
    storage: historyStorage,
    print: async () => "file:///x.pdf",
    share: async () => undefined,
    newId: ids(),
  });
  const storage = createMemorySyncStorage();
  const sync = createReportSync({
    api: server.api,
    history,
    storage,
    userId: opts.user ?? (() => "user-1"),
    enabled: opts.enabled ?? (() => true),
    vehicleFor: opts.vehicle ?? ((id) => ({ ready: true, id })),
    now: () => 42,
  });
  return { history, sync, storage, historyStorage };
}

describe("report sync", () => {
  it("uploads a new report without the full VIN and brings it back on another phone", async () => {
    const server = new FakeServer();
    const a = phone(server);
    const id = await a.history.getState().add(model("Prius"), VEHICLE);
    await a.sync.getState().sync();
    expect(a.sync.getState()).toMatchObject({ status: "idle", pending: 0, lastSyncedAt: 42 });
    const sent = JSON.stringify(server.pushes);
    expect(sent).not.toContain(VIN);
    expect(sent).toContain("***********123456");
    expect(server.records.get(id)?.data).toMatchObject({ vehicleId: VEHICLE, title: "Prius" });

    const b = phone(server);
    await b.sync.getState().sync();
    const [pulled] = b.history.getState().reports;
    expect(pulled?.id).toBe(id);
    expect(pulled?.model.vehicleName).toBe("Prius");
    expect(pulled?.model.vin).toEqual({ full: "***********123456", masked: "***********123456" });
    // Nothing goes back up from the second phone.
    expect(server.pushes).toHaveLength(1);
  });

  it("deletes on the server what was deleted here, and here what was deleted elsewhere", async () => {
    const server = new FakeServer();
    const a = phone(server);
    const b = phone(server);
    const first = await a.history.getState().add(model("One"), VEHICLE);
    const second = await a.history.getState().add(model("Two"), null);
    await a.sync.getState().sync();
    await b.sync.getState().sync();
    expect(b.history.getState().reports).toHaveLength(2);

    await a.history.getState().remove(first);
    await a.sync.getState().sync();
    expect(server.records.get(first)?.data).toBeNull();
    expect(a.history.getState().deletedIds).toEqual([]);

    await b.sync.getState().sync();
    expect(b.history.getState().reports.map((r) => r.id)).toEqual([second]);
    expect(b.history.getState().deletedIds).toEqual([]);
  });

  it("forgets a deletion of a report that never reached the server", async () => {
    const server = new FakeServer();
    const a = phone(server, { user: () => null });
    const id = await a.history.getState().add(model("Local"), null);
    await a.history.getState().remove(id);
    expect(a.history.getState().deletedIds).toEqual([id]);
    const signedIn = phone(server);
    // Same history, now signed in.
    const sync = createReportSync({
      api: server.api,
      history: a.history,
      storage: createMemorySyncStorage(),
      userId: () => "user-1",
      enabled: () => true,
      vehicleFor: (v) => ({ ready: true, id: v }),
    });
    await sync.getState().sync();
    expect(a.history.getState().deletedIds).toEqual([]);
    expect(server.pushes).toEqual([]);
    expect(signedIn.history.getState().reports).toEqual([]);
  });

  it("waits for the report's vehicle and leaves out a vehicle that is gone", async () => {
    const server = new FakeServer();
    let ready = false;
    const a = phone(server, {
      vehicle: (id) =>
        id === null ? { ready: true, id: null } : ready ? { ready: true, id } : { ready: false },
    });
    const id = await a.history.getState().add(model("Car"), VEHICLE);
    await a.sync.getState().sync();
    expect(server.pushes).toEqual([]);
    expect(a.sync.getState().pending).toBe(1);
    ready = true;
    await a.sync.getState().sync();
    expect(server.records.get(id)).toBeDefined();
    expect(a.sync.getState().pending).toBe(0);
  });

  it("tries again after an unknown vehicle answer and keeps refused reports on the phone", async () => {
    const server = new FakeServer();
    server.vehicles.clear();
    const a = phone(server);
    const id = await a.history.getState().add(model("Car"), VEHICLE);
    await a.sync.getState().sync();
    expect(a.sync.getState()).toMatchObject({ pending: 1, localOnly: {} });
    server.vehicles.add(VEHICLE);
    await a.sync.getState().sync();
    expect(server.records.get(id)).toBeDefined();

    const huge = model("Huge", {
      details: { big: { text: "x".repeat(300 * 1024) } } as unknown as ReportModel["details"],
    });
    const bigId = await a.history.getState().add(huge, null);
    const pushesBefore = server.pushes.length;
    await a.sync.getState().sync();
    expect(a.sync.getState().localOnly).toEqual({ [bigId]: "too_large" });
    expect(server.pushes.length).toBe(pushesBefore);
    expect(a.history.getState().reports.map((r) => r.id)).toContain(bigId);
  });

  it("records the server's version when an earlier upload's answer was lost", async () => {
    const server = new FakeServer();
    const a = phone(server);
    const id = await a.history.getState().add(model("Twice"), null);
    server.write(id, reportSyncInput(a.history.getState().reports[0]!, null));
    // The pull brings it back first; a push with a stale base would be a conflict either way.
    await a.sync.getState().sync();
    expect(a.sync.getState().pending).toBe(0);
    expect(a.history.getState().reports).toHaveLength(1);
  });

  it("does nothing when off, signed out or for another account, and reports network errors", async () => {
    const server = new FakeServer();
    let enabled = false;
    let user: string | null = null;
    const a = phone(server, { enabled: () => enabled, user: () => user });
    await a.history.getState().add(model("Car"), null);
    await a.sync.getState().sync();
    expect(a.sync.getState()).toMatchObject({ status: "off", pending: 1 });
    enabled = true;
    await a.sync.getState().sync();
    expect(a.sync.getState().status).toBe("signed_out");
    user = "user-1";
    await a.sync.getState().sync();
    expect(a.sync.getState()).toMatchObject({ status: "idle", pending: 0 });
    user = "user-2";
    await a.sync.getState().sync();
    expect(a.sync.getState().status).toBe("other_account");
    user = "user-1";
    server.offline = true;
    await a.sync.getState().sync();
    expect(a.sync.getState()).toMatchObject({ status: "error", error: "network" });
    expect(server.pushes).toHaveLength(1);
  });

  it("wipes reports from this device at web sign-out and gets the account's back at sign-in", async () => {
    const server = new FakeServer();
    let user: string | null = "user-1";
    const a = phone(server, { user: () => user });
    const first = await a.history.getState().add(model("One"), VEHICLE);
    const second = await a.history.getState().add(model("Two"), null);
    await a.sync.getState().sync();
    await a.history.getState().remove(first); // a deletion not synced yet
    await a.history.getState().add(model("Local"), null); // a report not synced yet
    const pushesBefore = server.pushes.length;

    user = null;
    await a.sync.getState().wipe();
    await a.history.getState().wipe();
    expect(a.history.getState()).toMatchObject({ reports: [], deletedIds: [] });
    expect(a.sync.getState()).toMatchObject({ status: "signed_out", pending: 0, lastSyncedAt: null });
    for (const saved of [a.historyStorage.value ?? "", a.storage.value ?? ""]) {
      expect(saved).not.toContain(VIN);
      expect(saved).not.toContain("One");
    }
    expect(JSON.parse(a.historyStorage.value ?? "{}")).toEqual({ v: 1, reports: [], deletedIds: [] });
    expect(JSON.parse(a.storage.value ?? "{}")).toMatchObject({ userId: null, cursor: "0", versions: {} });
    expect(server.pushes).toHaveLength(pushesBefore);

    user = "user-1";
    await a.sync.getState().sync();
    expect(
      a.history
        .getState()
        .reports.map((r) => r.id)
        .sort(),
    ).toEqual([first, second].sort());
    expect(server.pushes.flat().some((c) => c.deleted)).toBe(false);
  });

  it("keeps the cursor and versions across restarts", async () => {
    const server = new FakeServer();
    const a = phone(server);
    const id = await a.history.getState().add(model("Car"), null);
    await a.sync.getState().sync();
    const restarted = createReportSync({
      api: server.api,
      history: a.history,
      storage: createMemorySyncStorage(a.storage.value),
      userId: () => "user-2",
      enabled: () => true,
      vehicleFor: (v) => ({ ready: true, id: v }),
    });
    await restarted.getState().sync();
    // Bound to user-1 from the saved state.
    expect(restarted.getState().status).toBe("other_account");
    await a.history.getState().remove(id);
    expect(restarted.getState().pending).toBe(0); // counted at the next sync
  });

  it("ignores pulled report data that does not read", () => {
    const bad: SyncRecord = {
      kind: "report",
      id: VEHICLE,
      version: 1,
      createdAt: 1,
      updatedAt: 1,
      deleted: false,
      data: { nope: 1 },
    };
    expect(savedFromRecord(bad)).toBeNull();
  });
});
