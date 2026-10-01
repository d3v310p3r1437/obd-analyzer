// Pure permission rules (no React Native imports) so they can be unit-tested.

export type PermissionOutcome = "granted" | "denied" | "blocked";

/**
 * Android 12+ (API 31): BLUETOOTH_SCAN (declared neverForLocation in app.json) + BLUETOOTH_CONNECT.
 * Android 11 and older: BLE scanning requires ACCESS_FINE_LOCATION.
 */
export function requiredAndroidPermissions(apiLevel: number): string[] {
  return apiLevel >= 31
    ? ["android.permission.BLUETOOTH_SCAN", "android.permission.BLUETOOTH_CONNECT"]
    : ["android.permission.ACCESS_FINE_LOCATION"];
}

export function evaluatePermissionResults(results: Record<string, string>): PermissionOutcome {
  const values = Object.values(results);
  if (values.length === 0) return "denied";
  if (values.every((v) => v === "granted")) return "granted";
  return values.includes("never_ask_again") ? "blocked" : "denied";
}
