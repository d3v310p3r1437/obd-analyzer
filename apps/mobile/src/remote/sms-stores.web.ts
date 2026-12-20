// Web build of ./sms-stores.ts. The SMS fallback is not offered on the web: a browser cannot send an
// SMS, and the per-device SMS key (K_user) must not sit in browser storage. Every read is empty and every
// write is refused, so the remote-control screen never builds or signs a command SMS here.
// SECURITY-REVIEW: keeps K_user off the web entirely.

import type { DevicePhoneStore, SmsCounterStore, SmsKeyStore } from "./sms";

export interface SecureSmsStores {
  keys: SmsKeyStore;
  counters: SmsCounterStore;
  phones: DevicePhoneStore;
}

const refuse = () => Promise.reject(new Error("the SMS fallback is not available on the web"));

export function createSecureSmsStores(_currentUserId: () => string | null): SecureSmsStores {
  return {
    keys: { load: () => Promise.resolve(null), save: refuse, clear: () => Promise.resolve() },
    counters: { load: () => Promise.resolve(null), save: refuse },
    phones: { load: () => Promise.resolve(null), save: refuse, clear: () => Promise.resolve() },
  };
}
