export type ElmErrorCode =
  | "UNKNOWN_COMMAND"
  | "UNABLE_TO_CONNECT"
  | "CAN_ERROR"
  | "BUS_INIT_ERROR"
  | "BUS_BUSY"
  | "BUS_ERROR"
  | "DATA_ERROR"
  | "BUFFER_FULL"
  | "FB_ERROR"
  | "LV_RESET"
  | "STOPPED"
  | "INTERNAL_ERROR"
  | "ACT_ALERT"
  | "MALFORMED_RESPONSE"
  | "NOT_ELM"
  | "NOT_INITIALIZED"
  | "INVALID_REQUEST"
  | "WRITE_BLOCKED";

export class ElmError extends Error {
  constructor(
    readonly code: ElmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ElmError";
  }
}
