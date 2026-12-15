import { describe, expect, it } from "vitest";
import { PHONE_A, PHONE_B, createTestApp, errorCode, login, uuid } from "./helpers.js";

const VIN = "JTDKB20U093123456";
const CHASSIS = "ZVW30-1234567";

describe("vehicles", () => {
  it("stores only a keyed hash and a mask of the VIN, and never returns it", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    const created = await app.services.vehicles.create(userId, {
      name: "Prius",
      vin: VIN.toLowerCase(),
      year: 2009,
    });
    expect(created.vinMasked).toBe("***********123456");
    expect(created.vinValid17).toBe(true);
    expect(JSON.stringify(created)).not.toContain(VIN);
    expect(created).not.toHaveProperty("vinHash");

    const everything = JSON.stringify([
      app.repos.records.dump(),
      await app.services.vehicles.list(userId),
      await app.services.vehicles.get(userId, created.id),
      await app.services.sync.pull(userId, { cursor: "0", limit: 100 }),
      await app.services.privacy.exportData(userId),
      app.logger.entries,
    ]);
    expect(everything).not.toContain(VIN);
    expect(JSON.stringify(await app.services.sync.pull(userId, { cursor: "0", limit: 100 }))).not.toContain(
      "vinHash",
    );

    const matched = await app.services.vehicles.match(userId, ` ${VIN} `);
    expect(matched.id).toBe(created.id);
  });

  it("accepts JDM chassis numbers that are not 17 characters", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    const v = await app.services.vehicles.create(userId, { vin: CHASSIS });
    expect(v.vinValid17).toBe(false);
    expect(v.vinMasked).toBe("*******234567");
    expect(JSON.stringify(app.repos.records.dump())).not.toContain(CHASSIS);
  });

  it("supports create, update with version, and delete", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    const v = await app.services.vehicles.create(userId, { id: uuid(1), name: "Car" });
    expect(v.id).toBe(uuid(1));
    const updated = await app.services.vehicles.update(userId, v.id, { version: v.version, make: "Toyota" });
    expect(updated).toMatchObject({ name: "Car", make: "Toyota", version: 2 });
    // A stale version is a conflict, never an overwrite.
    expect(await errorCode(app.services.vehicles.update(userId, v.id, { version: 1, make: "Lexus" }))).toBe(
      "409 version_conflict",
    );
    expect(await errorCode(app.services.vehicles.create(userId, { id: uuid(1), name: "Other" }))).toBe(
      "409 id_exists",
    );
    await app.services.vehicles.delete(userId, v.id);
    expect(await errorCode(app.services.vehicles.get(userId, v.id))).toBe("404 not_found");
    expect(await app.services.vehicles.list(userId)).toEqual([]);
  });

  it("allows one vehicle per VIN in a garage", async () => {
    const app = createTestApp();
    const { userId } = await login(app, PHONE_A);
    await app.services.vehicles.create(userId, { vin: VIN });
    expect(await errorCode(app.services.vehicles.create(userId, { vin: VIN }))).toBe("409 duplicate_vin");
  });

  it("isolates owners: another user can neither see nor change a vehicle", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const b = await login(app, PHONE_B);
    const v = await app.services.vehicles.create(a.userId, { name: "A's car", vin: VIN });

    expect(await app.services.vehicles.list(b.userId)).toEqual([]);
    expect(await errorCode(app.services.vehicles.get(b.userId, v.id))).toBe("404 not_found");
    expect(await errorCode(app.services.vehicles.update(b.userId, v.id, { version: 1, name: "mine" }))).toBe(
      "404 not_found",
    );
    expect(await errorCode(app.services.vehicles.delete(b.userId, v.id))).toBe("404 not_found");
    expect(await errorCode(app.services.vehicles.match(b.userId, VIN))).toBe("404 not_found");
    // The same VIN in B's garage is unrelated to A's.
    await app.services.vehicles.create(b.userId, { vin: VIN });
    // Creating with A's id under B makes a separate record.
    const bCopy = await app.services.vehicles.create(b.userId, { id: v.id, name: "B's car" });
    expect(bCopy.name).toBe("B's car");
    expect((await app.services.vehicles.get(a.userId, v.id)).name).toBe("A's car");
  });

  it("validates input through the API layer", async () => {
    const app = createTestApp();
    const { tokens } = await login(app, PHONE_A);
    const auth = await app.api.authenticate(`Bearer ${tokens.accessToken}`);
    expect(await errorCode(app.api.createVehicle(auth, { vin: "bad vin!" }))).toBe("400 invalid_request");
    expect(await errorCode(app.api.createVehicle(auth, { name: "x", userId: "someone" }))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(app.api.getVehicle(auth, "../etc"))).toBe("400 invalid_id");
    expect(await errorCode(app.api.updateVehicle(auth, uuid(9), { name: "no version" }))).toBe(
      "400 invalid_request",
    );
    const v = await app.api.createVehicle(auth, { vin: VIN });
    expect(JSON.stringify(v)).not.toContain(VIN);
  });
});
