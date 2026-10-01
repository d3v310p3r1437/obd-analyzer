import { now as defaultNow } from "../util/env.js";

/**
 * Lets a bounded number of state-changing requests (e.g. clear DTCs, Mode 04) through an
 * ElmDriver for a short time. Closed by default; only an explicit, checked flow opens it
 * (DiagnosticSession.clearDtcs). CLAUDE.md hard rule 1.
 */
export class WriteGate {
  private remaining = 0;
  private until = 0;

  constructor(private readonly now: () => number = defaultNow) {}

  open(count: number, windowMs: number): void {
    this.remaining = count;
    this.until = this.now() + windowMs;
  }

  close(): void {
    this.remaining = 0;
    this.until = 0;
  }

  /** True (and uses up one write) if the gate is open. */
  tryConsume(): boolean {
    if (this.remaining <= 0 || this.now() > this.until) {
      this.close();
      return false;
    }
    this.remaining--;
    return true;
  }
}
