import { describe, expect, it } from "vitest";
import { evaluatePermissionResults, requiredAndroidPermissions } from "../src/ble/permissions-logic";

describe("requiredAndroidPermissions", () => {
  it("Android 12+ (API 31+) needs BLUETOOTH_SCAN and BLUETOOTH_CONNECT only", () => {
    expect(requiredAndroidPermissions(31)).toEqual([
      "android.permission.BLUETOOTH_SCAN",
      "android.permission.BLUETOOTH_CONNECT",
    ]);
    expect(requiredAndroidPermissions(35)).toHaveLength(2);
  });

  it("Android 11 and older need fine location for BLE scanning", () => {
    expect(requiredAndroidPermissions(30)).toEqual(["android.permission.ACCESS_FINE_LOCATION"]);
    expect(requiredAndroidPermissions(23)).toEqual(["android.permission.ACCESS_FINE_LOCATION"]);
  });
});

describe("evaluatePermissionResults", () => {
  it("granted only when every permission is granted", () => {
    expect(evaluatePermissionResults({ a: "granted", b: "granted" })).toBe("granted");
    expect(evaluatePermissionResults({ a: "granted", b: "denied" })).toBe("denied");
  });

  it("blocked when the user chose 'never ask again' (must open system settings)", () => {
    expect(evaluatePermissionResults({ a: "never_ask_again", b: "denied" })).toBe("blocked");
  });

  it("denied for an empty result", () => {
    expect(evaluatePermissionResults({})).toBe("denied");
  });
});
