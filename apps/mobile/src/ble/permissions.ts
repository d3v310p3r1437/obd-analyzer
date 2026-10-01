import { PermissionsAndroid, Platform, type Permission } from "react-native";
import {
  evaluatePermissionResults,
  requiredAndroidPermissions,
  type PermissionOutcome,
} from "./permissions-logic";

/**
 * Asks for the Bluetooth permissions this platform needs.
 * iOS shows its system prompt on first BLE use (text from app.json); the manager state then
 * reports "Unauthorized" if the user refused, which the connection flow (P1-13) handles.
 */
export async function ensureBlePermissions(): Promise<PermissionOutcome> {
  if (Platform.OS !== "android") return "granted";
  const apiLevel = typeof Platform.Version === "number" ? Platform.Version : Number(Platform.Version);
  const permissions = requiredAndroidPermissions(apiLevel) as Permission[];
  const results = await PermissionsAndroid.requestMultiple(permissions);
  return evaluatePermissionResults(results);
}
