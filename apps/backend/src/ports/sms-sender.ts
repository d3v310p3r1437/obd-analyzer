/**
 * Outgoing SMS port. The production provider is an owner decision (docs/OWNER-ACTIONS.md); until it is
 * made, only the dev/test senders in src/adapters/sms.ts exist and production refuses to start.
 */
export interface SmsSender {
  /** Human-readable name for startup logs. */
  readonly name: string;
  /** True only for real providers. Production refuses to start with a sender that is not. */
  readonly productionReady: boolean;
  /**
   * Sends a one-time login code. `to` is E.164 (e.g. "+97699112233"). Implementations must never log
   * the code or the full number.
   */
  sendOtp(to: string, code: string, ttlSeconds: number): Promise<void>;
}
