// expo-secure-store backed stores for the SMS fallback: iOS Keychain / Android Keystore-backed storage,
// WHEN_UNLOCKED_THIS_DEVICE_ONLY (readable only while the phone is unlocked, never restored from a
// backup onto another phone). Every entry is scoped to the signed-in user, so a second account on the
// same phone never sees or uses the first one's K_user, counters or device numbers.
// SECURITY-REVIEW: K_user and the counters live here.

import * as SecureStore from "expo-secure-store";
import { normalizePhone } from "../auth/phone";
import {
  type DevicePhoneStore,
  type SmsCounterStore,
  type SmsKeyStore,
  parseCounterValue,
  parseSmsCredential,
  serializeSmsCredential,
  storeKey,
} from "./sms";

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export interface SecureSmsStores {
  keys: SmsKeyStore;
  counters: SmsCounterStore;
  phones: DevicePhoneStore;
}

/** `currentUserId` = the signed-in user; with none every read is empty and every write fails. */
export function createSecureSmsStores(currentUserId: () => string | null): SecureSmsStores {
  const key = (prefix: string, ...parts: string[]): string => {
    const user = currentUserId();
    if (user === null) throw new Error("not signed in");
    return storeKey(prefix, user, ...parts);
  };
  const read = async (prefix: string, ...parts: string[]): Promise<string | null> => {
    if (currentUserId() === null) return null;
    return SecureStore.getItemAsync(key(prefix, ...parts), OPTIONS);
  };

  return {
    keys: {
      load: async (deviceId) => parseSmsCredential(await read("obda.smskey.v1", deviceId)),
      save: async (deviceId, credential) =>
        SecureStore.setItemAsync(
          key("obda.smskey.v1", deviceId),
          serializeSmsCredential(credential),
          OPTIONS,
        ),
      clear: async (deviceId) => SecureStore.deleteItemAsync(key("obda.smskey.v1", deviceId), OPTIONS),
    },
    counters: {
      load: async (deviceId, kid) => parseCounterValue(await read("obda.smsctr.v1", deviceId, kid)),
      save: async (deviceId, kid, ctr) =>
        SecureStore.setItemAsync(key("obda.smsctr.v1", deviceId, kid), String(ctr), OPTIONS),
    },
    phones: {
      async load(deviceId) {
        const raw = await read("obda.devphone.v1", deviceId);
        if (raw === null) return null;
        const phone = normalizePhone(raw);
        return phone.ok ? phone.e164 : null;
      },
      save: async (deviceId, e164) =>
        SecureStore.setItemAsync(key("obda.devphone.v1", deviceId), e164, OPTIONS),
      clear: async (deviceId) => SecureStore.deleteItemAsync(key("obda.devphone.v1", deviceId), OPTIONS),
    },
  };
}
