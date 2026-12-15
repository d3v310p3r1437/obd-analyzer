import { nrcName, type NrcName } from "./nrc.js";

export type UdsErrorCode =
  /** The ECU answered with a negative response (see `UdsNegativeResponseError`). */
  | "NEGATIVE_RESPONSE"
  /** No answer within the timeout. */
  | "NO_RESPONSE"
  /** The ECU kept answering "response pending" (NRC 0x78) longer than allowed. */
  | "RESPONSE_PENDING_TIMEOUT"
  /** The answer does not match the request (wrong service, sub-function, DID or length). */
  | "MALFORMED_RESPONSE"
  /** Bad arguments (out-of-range DID, mask, too many DIDs for one request...). */
  | "INVALID_REQUEST"
  /** A state-changing service was requested without an open write gate (CLAUDE.md hard rule 1). */
  | "WRITE_BLOCKED";

export class UdsError extends Error {
  constructor(
    readonly code: UdsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "UdsError";
  }
}

export class UdsNegativeResponseError extends UdsError {
  readonly nrcName: NrcName | "unknown";

  constructor(
    /** Service id of the rejected request. */
    readonly service: number,
    /** Negative response code. */
    readonly nrc: number,
  ) {
    const name = nrcName(nrc);
    super("NEGATIVE_RESPONSE", `service 0x${hex2(service)} rejected with NRC 0x${hex2(nrc)} (${name})`);
    this.name = "UdsNegativeResponseError";
    this.nrcName = name;
  }
}

export function hex2(n: number): string {
  return n.toString(16).toUpperCase().padStart(2, "0");
}
