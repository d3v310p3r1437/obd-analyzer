import { describe, expect, it } from "vitest";
import { createGarageStore } from "../src/store/garage";
import { createSettingsStore } from "../src/store/settings";

describe("settings store", () => {
  it("starts with Mongolian, system theme, engineer mode off, onboarding not done", () => {
    const s = createSettingsStore().getState();
    expect(s).toMatchObject({ language: "mn", theme: "system", engineerMode: false, onboarded: false });
  });

  it("updates settings", () => {
    const store = createSettingsStore();
    store.getState().setLanguage("en");
    store.getState().setTheme("dark");
    store.getState().setEngineerMode(true);
    store.getState().completeOnboarding();
    expect(store.getState()).toMatchObject({
      language: "en",
      theme: "dark",
      engineerMode: true,
      onboarded: true,
    });
  });
});

describe("garage store", () => {
  it("adds vehicles with a masked VIN label and selects the first one", () => {
    const store = createGarageStore();
    const id = store.getState().addVehicle({ vin: "1D4GP00R55B123456", name: "Prius" });
    const v = store.getState().vehicles[0];
    expect(v).toMatchObject({ id, name: "Prius", vin: "1D4GP00R55B123456", vinMasked: "***********123456" });
    expect(store.getState().selectedId).toBe(id);
  });

  it("refuses duplicate VINs and removes vehicles", () => {
    const store = createGarageStore();
    const id = store.getState().addVehicle({ vin: "1D4GP00R55B123456", name: "A" });
    expect(() => store.getState().addVehicle({ vin: "1d4gp00r55b123456", name: "B" })).toThrow();
    store.getState().addVehicle({ vin: null, name: "JDM (VIN байхгүй)" });
    expect(store.getState().vehicles).toHaveLength(2);
    store.getState().removeVehicle(id);
    expect(store.getState().vehicles.map((v) => v.name)).toEqual(["JDM (VIN байхгүй)"]);
    expect(store.getState().selectedId).toBe(store.getState().vehicles[0]?.id);
  });
});
