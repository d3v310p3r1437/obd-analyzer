/**
 * Structured logger port. Callers must never pass secrets, OTP codes, tokens, full phone numbers or VINs
 * (CLAUDE.md rule 6). Fields are limited to ids, counters and error names.
 */
export type LogFields = Record<string, string | number | boolean | null>;

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** One JSON object per line on stdout/stderr. `level` and `message` always win over caller fields. */
export const jsonLogger: Logger = {
  info: (message, fields) => console.log(JSON.stringify({ ...fields, level: "info", message })),
  warn: (message, fields) => console.warn(JSON.stringify({ ...fields, level: "warn", message })),
  error: (message, fields) => console.error(JSON.stringify({ ...fields, level: "error", message })),
};
