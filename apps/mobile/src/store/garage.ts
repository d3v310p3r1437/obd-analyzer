import { maskVin } from "@obda/core";
import { createStore, useStore } from "zustand";

export interface Vehicle {
  id: string;
  /** User-given name; null until the user names it (UI shows a fallback). */
  name: string | null;
  /** Full VIN stays on the device; never log it (CLAUDE.md rule 6). Null for JDM cars without one. */
  vin: string | null;
  vinMasked: string | null;
}

export interface GarageState {
  vehicles: Vehicle[];
  selectedId: string | null;
  addVehicle(input: { vin: string | null; name: string | null }): string;
  removeVehicle(id: string): void;
  select(id: string): void;
}

let counter = 0;
const newId = () => `veh_${Date.now().toString(36)}_${(counter++).toString(36)}`;

export function createGarageStore() {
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
        name,
        vin: normalized,
        vinMasked: normalized ? maskVin(normalized) : null,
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
  }));
}

export const garageStore = createGarageStore();

export function useGarage<T>(selector: (s: GarageState) => T): T {
  return useStore(garageStore, selector);
}
