// Opens the system SMS composer with the device's number and the signed text; the user sends it.

import * as SMS from "expo-sms";

export type ComposeResult = "sent" | "cancelled" | "unknown";

export interface SmsComposer {
  isAvailable(): Promise<boolean>;
  compose(toE164: string, text: string): Promise<ComposeResult>;
}

export const expoSmsComposer: SmsComposer = {
  isAvailable: () => SMS.isAvailableAsync().catch(() => false),
  async compose(toE164, text) {
    const { result } = await SMS.sendSMSAsync([toE164], text);
    // Android answers "unknown": the composer cannot tell whether the user pressed send.
    return result === "sent" || result === "cancelled" ? result : "unknown";
  },
};
