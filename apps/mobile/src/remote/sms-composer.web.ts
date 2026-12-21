// Web build of ./sms-composer.ts: browsers cannot send an SMS, so the fallback is reported unavailable.
export type ComposeResult = "sent" | "cancelled" | "unknown";

export interface SmsComposer {
  isAvailable(): Promise<boolean>;
  compose(toE164: string, text: string): Promise<ComposeResult>;
}

export const expoSmsComposer: SmsComposer = {
  isAvailable: () => Promise.resolve(false),
  compose: () => Promise.reject(new Error("SMS is not available on the web")),
};
