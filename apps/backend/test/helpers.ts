import { OutboxAlertNotifier } from "../src/adapters/alert-notifier.js";
import { createMemoryRepositories, type MemoryRepositories } from "../src/adapters/memory.js";
import { OutboxSmsSender } from "../src/adapters/sms.js";
import { type AppServices, type CreateServicesOptions, createServices } from "../src/app.js";
import type { TokenPair } from "../src/auth/session-service.js";
import { type AppConfig, loadConfig } from "../src/config.js";
import { Api } from "../src/http/api.js";
import { ManualClock } from "../src/shared/clock.js";
import type { LogFields, Logger } from "../src/shared/logger.js";
import type { MqttMessage, MqttSubscription, MqttTransport } from "../src/ports/mqtt.js";

export const TEST_SECRET = "test-secret-0123456789-abcdefghijklmnop";

export interface LogEntry {
  level: "info" | "warn" | "error";
  message: string;
  fields: LogFields | undefined;
}

/** Logger that records every line, to assert that no secret or phone number is logged. */
export class RecordingLogger implements Logger {
  readonly entries: LogEntry[] = [];
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: "info", message, fields });
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: "warn", message, fields });
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: "error", message, fields });
  }
  text(): string {
    return JSON.stringify(this.entries);
  }
}

export interface TestApp {
  services: AppServices;
  api: Api;
  config: AppConfig;
  clock: ManualClock;
  sms: OutboxSmsSender;
  repos: MemoryRepositories;
  logger: RecordingLogger;
  notifier: OutboxAlertNotifier;
}

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({ NODE_ENV: "test", SERVER_SECRET: TEST_SECRET, ...overrides });
}

export function createTestApp(
  overrides: Record<string, string> = {},
  options: Pick<
    CreateServicesOptions,
    | "dataStores"
    | "deviceStores"
    | "commandSigner"
    | "mqttTransport"
    | "stepUpStore"
    | "smsKeyDeriver"
    | "kidSyncStores"
    | "smsKeyStateStore"
  > = {},
): TestApp {
  const config = testConfig(overrides);
  const clock = new ManualClock();
  const sms = new OutboxSmsSender();
  const logger = new RecordingLogger();
  const repos = createMemoryRepositories(clock);
  const notifier = new OutboxAlertNotifier();
  const services = createServices(config, {
    clock,
    logger,
    sms,
    repositories: repos,
    alertNotifier: notifier,
    ...options,
  });
  return { services, api: new Api(services), config, clock, sms, repos, logger, notifier };
}

export const PHONE_A = "+97699112233";
/** A Mongolian mobile number no other test uses (tests on a shared database must not share accounts). */
export function randomPhone(): string {
  const digits = crypto.getRandomValues(new Uint32Array(1))[0]! % 10_000_000;
  return `+9769${digits.toString().padStart(7, "0")}`;
}
export const PHONE_B = "+97688001122";
export const IP_A = "203.0.113.10";

let ipCounter = 1;
/** A fresh client address per call, so per-IP limits do not interfere between logins in one test. */
export function freshIp(): string {
  ipCounter += 1;
  return `198.51.100.${ipCounter % 250}`;
}

export interface LoggedIn {
  userId: string;
  tokens: TokenPair;
}

/** Full OTP login through the services: request a code, read it from the outbox, verify it. */
export async function login(
  app: TestApp,
  phone: string,
  deviceName: string | null = null,
): Promise<LoggedIn> {
  const ip = freshIp();
  await app.services.otp.requestCode({ phone, ip });
  const code = app.sms.lastCodeFor(phone);
  if (code === undefined) throw new Error("no code sent");
  const user = await app.services.otp.verifyCode({ phone, code, ip });
  const tokens = await app.services.sessions.issue(user.userId, deviceName);
  return { userId: user.userId, tokens };
}

/** The ApiError code a promise rejects with. */
export async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    const e = err as { code?: unknown; status?: unknown };
    return `${String(e.status)} ${String(e.code)}`;
  }
  throw new Error("expected the call to fail");
}

export const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

/** In-process stand-in for the broker connection: tests push messages with `deliver`. */
export class FakeMqttTransport implements MqttTransport {
  readonly name = "fake";
  subscriptions: readonly MqttSubscription[] = [];
  started = false;
  /** Set to make `start` fail (broker refused the connection or a subscription). */
  failStart: Error | null = null;
  /** Set to make `publish` fail (broker unreachable). */
  failPublish: Error | null = null;
  /** Every published message, oldest first. */
  readonly published: { topic: string; payload: string; qos: 0 | 1 }[] = [];
  private onMessage: ((message: MqttMessage) => void) | null = null;

  async start(
    subscriptions: readonly MqttSubscription[],
    onMessage: (message: MqttMessage) => void,
  ): Promise<void> {
    if (this.failStart) throw this.failStart;
    this.subscriptions = subscriptions;
    this.onMessage = onMessage;
    this.started = true;
  }

  async stop(): Promise<void> {
    this.onMessage = null;
    this.started = false;
  }

  async publish(topic: string, payload: Uint8Array, qos: 0 | 1): Promise<void> {
    if (this.failPublish) throw this.failPublish;
    this.published.push({ topic, payload: new TextDecoder().decode(payload), qos });
  }

  /** Delivers a message as the broker would (only while started). */
  deliver(topic: string, payload: string | Uint8Array): void {
    const bytes = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
    this.onMessage?.({ topic, payload: bytes });
  }
}
