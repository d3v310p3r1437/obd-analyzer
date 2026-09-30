export class TransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransportError";
  }
}

export class TransportTimeoutError extends TransportError {
  constructor(message = "transport timed out") {
    super(message);
    this.name = "TransportTimeoutError";
  }
}

export class TransportClosedError extends TransportError {
  constructor(message = "transport closed", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransportClosedError";
  }
}

export class TransportAbortError extends TransportError {
  constructor(reason?: unknown) {
    super("operation aborted", { cause: reason });
    this.name = "AbortError";
  }
}
