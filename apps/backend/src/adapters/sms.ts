import type { SmsProviderName } from "../config.js";
import type { SmsSender } from "../ports/sms-sender.js";
import type { Logger } from "../shared/logger.js";
import { maskPhone } from "../shared/phone.js";

export interface OutboxMessage {
  to: string;
  code: string;
  ttlSeconds: number;
}

function isDevEnv(nodeEnv: string | undefined): boolean {
  return nodeEnv === "development" || nodeEnv === "test";
}

/**
 * Test sender: keeps messages in memory so tests can read the code. Never sends anything.
 */
export class OutboxSmsSender implements SmsSender {
  readonly name = "outbox";
  readonly productionReady = false;
  readonly messages: OutboxMessage[] = [];
  /** Set to make the next sends fail (simulates a provider outage). */
  failNext = 0;

  async sendOtp(to: string, code: string, ttlSeconds: number): Promise<void> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("outbox: simulated provider failure");
    }
    this.messages.push({ to, code, ttlSeconds });
  }

  /** The code of the latest message to `to`. */
  lastCodeFor(to: string): string | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m && m.to === to) return m.code;
    }
    return undefined;
  }
}

/**
 * Local development sender: prints the code so a developer can log in without an SMS provider.
 * Exists only when NODE_ENV is explicitly development or test, so a misconfigured server (production,
 * unset or unknown NODE_ENV) can never print codes.
 */
export class ConsoleSmsSender implements SmsSender {
  readonly name = "console";
  readonly productionReady = false;

  constructor(
    private readonly logger: Logger,
    nodeEnv: string | undefined,
  ) {
    if (!isDevEnv(nodeEnv)) throw new Error("ConsoleSmsSender is for NODE_ENV=development or test only");
  }

  async sendOtp(to: string, code: string, ttlSeconds: number): Promise<void> {
    // DEV ONLY: the code is printed on purpose. The phone number stays masked even here.
    this.logger.warn("dev-sms: OTP code (development only)", { to: maskPhone(to), code, ttlSeconds });
  }
}

/**
 * Builds the configured sender. Only dev/test senders exist until the owner picks a provider
 * (docs/OWNER-ACTIONS.md); production refuses them here as well as in `loadConfig`.
 */
export function createSmsSender(provider: SmsProviderName, nodeEnv: string, logger: Logger): SmsSender {
  if (!isDevEnv(nodeEnv)) {
    throw new Error(`SMS provider "${provider}" is development-only (NODE_ENV=development or test)`);
  }
  switch (provider) {
    case "console":
      return new ConsoleSmsSender(logger, nodeEnv);
    case "outbox":
      return new OutboxSmsSender();
  }
}
