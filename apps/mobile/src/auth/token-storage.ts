// Where the signed-in session survives app restarts. The app stores one small JSON value: the refresh
// token, its expiry, the session/user ids and the masked phone number. The access token stays in memory.
// Production: expo-secure-store (iOS Keychain / Android Keystore, see ./secure-token-storage.ts).

export interface TokenStorage {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
  clear(): Promise<void>;
}

/** Tests and builds without a secure store: nothing survives a restart. */
export function createMemoryTokenStorage(
  initial: string | null = null,
): TokenStorage & { peek(): string | null } {
  let value = initial;
  return {
    load: () => Promise.resolve(value),
    save: (v) => {
      value = v;
      return Promise.resolve();
    },
    clear: () => {
      value = null;
      return Promise.resolve();
    },
    peek: () => value,
  };
}
