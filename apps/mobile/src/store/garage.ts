import { maskVin } from "@obda/core";
import { createStore, useStore } from "zustand";

export interface Vehicle {
  /** UUID (v4), so the same id can be used on the server when the garage syncs (`/v1/sync`). */
  id: string;
  /** User-given name; null until the user names it (UI shows a fallback). */
  name: string | null;
  /** Full VIN stays on the device; never log it (CLAUDE.md rule 6). Null for JDM cars without one. */
  vin: string | null;
  /** Label for the UI: from the local VIN, or the server's masked one for a vehicle synced from elsewhere. */
  vinMasked: string | null;
  /**
   * Whether the full VIN may be sent to the server (sync). null = not asked yet: the VIN is not sent and
   * the server's copy is left alone; false = do not send, and clear it on the server; true = send.
   */
  shareVin: boolean | null;
}

export interface GarageState {
  vehicles: Vehicle[];
  selectedId: string | null;
  addVehicle(input: { vin: string | null; name: string | null }): string;
  removeVehicle(id: string): void;
  select(id: string): void;
  /** Renames a vehicle; a blank name clears it. */
  renameVehicle(id: string, name: string | null): void;
  setShareVin(id: string, share: boolean): void;
  /** Replaces the whole list (sync and restoring the saved garage); keeps the selection valid. */
  replaceVehicles(vehicles: Vehicle[]): void;
}

/** Longest name the server accepts. */
export const MAX_VEHICLE_NAME = 80;

/** Trimmed, at most MAX_VEHICLE_NAME characters, null when blank. */
export function normalizeVehicleName(name: string | null): string | null {
  const trimmed = name?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed.slice(0, MAX_VEHICLE_NAME).trim();
}

type RandomBytes = (length: number) => Uint8Array;

function platformRandomBytes(): RandomBytes {
  const c = (globalThis as { crypto?: { getRandomValues?<T extends Uint8Array>(a: T): T } }).crypto;
  const fill = c?.getRandomValues;
  if (typeof fill === "function") return (length) => fill.call(c, new Uint8Array(length));
  // Ids are not secrets: without a CSPRNG a non-cryptographic source is enough to avoid collisions.
  return (length) => Uint8Array.from({ length }, () => Math.floor(Math.random() * 256));
}

/** A random (version 4) UUID in lower case. */
export function newVehicleId(random: RandomBytes = platformRandomBytes()): string {
  const b = random(16);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function createGarageStore(deps: { newId?(): string } = {}) {
  const newId = deps.newId ?? (() => newVehicleId());
  const update = (vehicles: Vehicle[], id: string, change: (v: Vehicle) => Vehicle) =>
    vehicles.map((v) => (v.id === id ? change(v) : v));

  return createStore<GarageState>()((set, get) => ({
    vehicles: [],
    selectedId: null,
    addVehicle({ vin, name }) {
      const normalized = vin?.trim().toUpperCase() || null;
      if (normalized && get().vehicles.some((v) => v.vin === normalized)) {
        throw new Error("vehicle with this VIN already exists");
      }
      const id = newId();
      const vehicle: Vehicle = {
        id,
        name: normalizeVehicleName(name),
        vin: normalized,
        vinMasked: normalized ? maskVin(normalized) : null,
        shareVin: null,
      };
      set((s) => ({ vehicles: [...s.vehicles, vehicle], selectedId: s.selectedId ?? id }));
      return id;
    },
    removeVehicle(id) {
      set((s) => {
        const vehicles = s.vehicles.filter((v) => v.id !== id);
        const selectedId = s.selectedId === id ? (vehicles[0]?.id ?? null) : s.selectedId;
        return { vehicles, selectedId };
      });
    },
    select(id) {
      if (get().vehicles.some((v) => v.id === id)) set({ selectedId: id });
    },
    renameVehicle(id, name) {
      set((s) => ({ vehicles: update(s.vehicles, id, (v) => ({ ...v, name: normalizeVehicleName(name) })) }));
    },
    setShareVin(id, share) {
      set((s) => ({ vehicles: update(s.vehicles, id, (v) => ({ ...v, shareVin: share })) }));
    },
    replaceVehicles(vehicles) {
      set((s) => {
        const selectedId =
          s.selectedId !== null && vehicles.some((v) => v.id === s.selectedId)
            ? s.selectedId
            : (vehicles[0]?.id ?? null);
        return { vehicles, selectedId };
      });
    },
  }));
}

export const garageStore = createGarageStore();

export function useGarage<T>(selector: (s: GarageState) => T): T {
  return useStore(garageStore, selector);
}
