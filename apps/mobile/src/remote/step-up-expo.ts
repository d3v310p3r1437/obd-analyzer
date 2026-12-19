// StepUpAuthenticator on expo-local-authentication: Face ID / Touch ID / Android biometrics, with the
// phone's own PIN/passcode as fallback. Nothing enrolled (SecurityLevel.NONE) = high-risk commands refused.
// SECURITY-REVIEW.

import * as LocalAuthentication from "expo-local-authentication";
import { type StepUpAuthenticator, stepUpFailureOf } from "./step-up";

export const expoStepUp: StepUpAuthenticator = {
  async availability() {
    try {
      const level = await LocalAuthentication.getEnrolledLevelAsync();
      return level === LocalAuthentication.SecurityLevel.NONE ? "not_enrolled" : "ready";
    } catch {
      return "unavailable";
    }
  },
  async authenticate(prompt) {
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: prompt.message,
        cancelLabel: prompt.cancelLabel,
        // The phone's PIN/passcode is an accepted fallback (SECURITY.md §3 "биометр/PIN").
        disableDeviceFallback: false,
      });
      return result.success ? { ok: true } : { ok: false, reason: stepUpFailureOf(String(result.error)) };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  },
};
