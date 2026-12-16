import { z } from "zod";
import type { StoredRecord, VehicleData } from "../ports/records.js";
import type { ServerKeys } from "../shared/crypto.js";
import { keyedHash, randomUuid } from "../shared/crypto.js";
import { ApiError, conflict, notFound } from "../shared/errors.js";
import { uuidSchema, versionSchema } from "../shared/schemas.js";
import { VEHICLE_IDENTIFIER, normalizeVehicleIdentifier, protectVin, scrubText } from "../shared/vin.js";
import type { RecordStore, WriteResult } from "../sync/record-store.js";

const text = (max: number) => z.string().trim().min(1).max(max);

/** VIN or JDM chassis number as typed; normalized to upper case without spaces. Stored only hashed+masked. */
export const vinInputSchema = z
  .string()
  .max(40)
  .transform(normalizeVehicleIdentifier)
  .pipe(z.string().regex(VEHICLE_IDENTIFIER, "VIN (17 chars) or chassis number (4-20 chars)"));

/**
 * Vehicle fields as sent by clients. Every field is optional: on update an absent field keeps its value,
 * `null` clears it. The full `vin` is accepted on input only.
 */
export const vehicleFieldsSchema = z.strictObject({
  name: text(80).nullable().optional(),
  vin: vinInputSchema.nullable().optional(),
  make: text(40).nullable().optional(),
  model: text(60).nullable().optional(),
  year: z.number().int().min(1950).max(2100).nullable().optional(),
  profileId: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)
    .nullable()
    .optional(),
});
export type VehicleFields = z.infer<typeof vehicleFieldsSchema>;

export const createVehicleSchema = vehicleFieldsSchema.extend({ id: uuidSchema.optional() });
/** Updates name the version they are based on (optimistic concurrency): a stale version is a 409, never an overwrite. */
export const updateVehicleSchema = vehicleFieldsSchema.extend({ version: versionSchema });
export const matchVehicleSchema = z.strictObject({ vin: vinInputSchema });

/** What the API returns. Never contains the full VIN or its hash. */
export interface VehicleView {
  id: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  name: string | null;
  vinMasked: string | null;
  vinValid17: boolean | null;
  make: string | null;
  model: string | null;
  year: number | null;
  profileId: string | null;
}

const EMPTY_VEHICLE: VehicleData = {
  name: null,
  vinHash: null,
  vinMasked: null,
  vinValid17: null,
  make: null,
  model: null,
  year: null,
  profileId: null,
};

/** Applies client fields on top of `base` (absent = keep, null = clear). */
export function mergeVehicle(base: VehicleData, fields: VehicleFields, keys: ServerKeys): VehicleData {
  const next: VehicleData = { ...base };
  // Free text: a VIN or chassis number typed into the name is masked like everywhere else.
  if (fields.name !== undefined) next.name = scrubText(fields.name);
  if (fields.make !== undefined) next.make = fields.make;
  if (fields.model !== undefined) next.model = fields.model;
  if (fields.year !== undefined) next.year = fields.year;
  if (fields.profileId !== undefined) next.profileId = fields.profileId;
  if (fields.vin === null) {
    next.vinHash = null;
    next.vinMasked = null;
    next.vinValid17 = null;
  } else if (fields.vin !== undefined) {
    const protectedVin = protectVin(fields.vin, keys.vin);
    next.vinHash = protectedVin.vinHash;
    next.vinMasked = protectedVin.vinMasked;
    next.vinValid17 = protectedVin.vinValid17;
  }
  return next;
}

export function newVehicleData(fields: VehicleFields, keys: ServerKeys): VehicleData {
  return mergeVehicle(EMPTY_VEHICLE, fields, keys);
}

export function vehicleView(record: StoredRecord<"vehicle">): VehicleView {
  const d = record.data ?? EMPTY_VEHICLE;
  return {
    id: record.id,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    name: d.name,
    vinMasked: d.vinMasked,
    vinValid17: d.vinValid17,
    make: d.make,
    model: d.model,
    year: d.year,
    profileId: d.profileId,
  };
}

/** Vehicle data as sent to clients in sync: the stored data without the VIN hash. */
export function vehicleSyncData(data: VehicleData): Omit<VehicleData, "vinHash"> {
  const { vinHash: _hash, ...rest } = data;
  return rest;
}

/** CRUD of the signed-in user's garage. Every call is scoped to `userId`. */
export class VehicleService {
  constructor(
    private readonly store: RecordStore,
    private readonly keys: ServerKeys,
  ) {}

  async list(userId: string): Promise<VehicleView[]> {
    return (await this.store.list(userId, "vehicle")).map(vehicleView);
  }

  async get(userId: string, id: string): Promise<VehicleView> {
    return vehicleView(await this.live(userId, id));
  }

  async create(userId: string, input: z.infer<typeof createVehicleSchema>): Promise<VehicleView> {
    const { id: requestedId, ...fields } = input;
    const id = requestedId ?? randomUuid();
    const data = newVehicleData(fields, this.keys);
    await this.assertVinUnique(userId, id, data);
    const result = await this.store.write(userId, "vehicle", id, null, data);
    return vehicleView(this.unwrap(result));
  }

  async update(userId: string, id: string, input: z.infer<typeof updateVehicleSchema>): Promise<VehicleView> {
    const { version, ...fields } = input;
    const current = await this.live(userId, id);
    const data = mergeVehicle(current.data ?? EMPTY_VEHICLE, fields, this.keys);
    await this.assertVinUnique(userId, id, data);
    const result = await this.store.write(userId, "vehicle", id, version, data);
    return vehicleView(this.unwrap(result));
  }

  async delete(userId: string, id: string, version?: number): Promise<void> {
    const current = await this.live(userId, id);
    this.unwrap(await this.store.write(userId, "vehicle", id, version ?? current.version, null));
  }

  /** Finds the user's vehicle with this VIN (by keyed hash). */
  async match(userId: string, vin: string): Promise<VehicleView> {
    const hash = keyedHash(this.keys.vin, "vin", normalizeVehicleIdentifier(vin));
    const found = (await this.store.list(userId, "vehicle")).find((v) => v.data?.vinHash === hash);
    if (!found) throw notFound();
    return vehicleView(found);
  }

  /** One vehicle per VIN in a garage (the app enforces the same). */
  async assertVinUnique(userId: string, id: string, data: VehicleData): Promise<void> {
    const duplicate = await this.findDuplicateVin(userId, id, data);
    if (duplicate) throw conflict("duplicate_vin");
  }

  async findDuplicateVin(
    userId: string,
    id: string,
    data: VehicleData,
  ): Promise<StoredRecord<"vehicle"> | null> {
    if (data.vinHash === null) return null;
    const all = await this.store.list(userId, "vehicle");
    return all.find((v) => v.id !== id && v.data?.vinHash === data.vinHash) ?? null;
  }

  private async live(userId: string, id: string): Promise<StoredRecord<"vehicle">> {
    const record = await this.store.get(userId, "vehicle", id);
    if (!record || record.deleted) throw notFound();
    return record;
  }

  private unwrap(result: WriteResult<"vehicle">): StoredRecord<"vehicle"> {
    if (result.status === "conflict") {
      throw new ApiError(409, result.reason === "already_exists" ? "id_exists" : "version_conflict");
    }
    return result.record;
  }
}
