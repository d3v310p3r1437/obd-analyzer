import { base64urlEncode } from "@obda/core";
import {
  signStepUp,
  stepUpAccountPurpose,
  stepUpCommandPurpose,
  stepUpOrgInvitePurpose,
  stepUpOrgTransferPurpose,
  stepUpPublicKey,
  stepUpSecretKeyFromSeed,
  stepUpSharePurpose,
  stepUpUnbindPurpose,
} from "@obda/protocol";
import { OutboxAlertNotifier } from "../src/adapters/alert-notifier.js";
import { createMemoryRepositories, type MemoryRepositories } from "../src/adapters/memory.js";
import { OutboxSmsSender } from "../src/adapters/sms.js";
import { type AppServices, type CreateServicesOptions, createServices } from "../src/app.js";
import type { AuthContext, TokenPair } from "../src/auth/session-service.js";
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
  /** The Api methods that need a step-up proof, each with a fresh proof made for its purpose. */
  step: SteppedApi;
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
  const app = { services, api: new Api(services), config, clock, sms, repos, logger, notifier } as TestApp;
  app.step = steppedApi(app);
  return app;
}

const sessionKeys = new WeakMap<AppServices, Map<string, Uint8Array>>();

/**
 * A server-checked step-up proof for `purpose`, as the phone app makes one. The first call for a session
 * enrolls a test key for it (as the app does at sign-in), replacing any key the session had.
 */
export async function stepUpProof(app: TestApp, auth: AuthContext, purpose: string): Promise<string> {
  let keys = sessionKeys.get(app.services);
  if (!keys) {
    keys = new Map();
    sessionKeys.set(app.services, keys);
  }
  let sk = keys.get(auth.sessionId);
  if (!sk) {
    sk = stepUpSecretKeyFromSeed(crypto.getRandomValues(new Uint8Array(48)));
    await app.services.stepUp.enroll(auth.userId, auth.sessionId, base64urlEncode(stepUpPublicKey(sk)));
    keys.set(auth.sessionId, sk);
  }
  const c = await app.api.stepUpChallenge(auth, { purpose });
  const sig = signStepUp(
    { challengeId: c.challengeId, nonce: c.nonce, sessionId: auth.sessionId, purpose },
    sk,
  );
  return `${c.challengeId}.${sig}`;
}

const STEP_UP_COMMANDS: readonly string[] = ["UNLOCK", "ENGINE_START", "ENGINE_STOP"];

function steppedApi(app: TestApp) {
  const proof = (auth: AuthContext, purpose: string) => stepUpProof(app, auth, purpose);
  const api = () => app.api;
  return {
    createAccessInvite: async (auth: AuthContext, deviceId: string, body: unknown) =>
      api().createAccessInvite(
        auth,
        deviceId,
        body,
        await proof(auth, stepUpSharePurpose(deviceId, { kind: "invite" })),
      ),
    approveAccessGrant: async (auth: AuthContext, deviceId: string, grantId: string) =>
      api().approveAccessGrant(
        auth,
        deviceId,
        grantId,
        await proof(auth, stepUpSharePurpose(deviceId, { kind: "approve", grantId })),
      ),
    /** With a proof made for turning the position on (turning it off needs none). */
    setAccessGrantLocation: async (auth: AuthContext, deviceId: string, grantId: string, allowed: boolean) =>
      api().setAccessGrantLocation(
        auth,
        deviceId,
        grantId,
        { allowed },
        allowed ? await proof(auth, stepUpSharePurpose(deviceId, { kind: "locate", grantId })) : undefined,
      ),
    transferOrg: async (auth: AuthContext, orgId: string, memberId: string) =>
      api().transferOrg(auth, orgId, { memberId }, await proof(auth, stepUpOrgTransferPurpose(orgId))),
    createOrgInvite: async (auth: AuthContext, orgId: string, body: unknown) =>
      api().createOrgInvite(auth, orgId, body, await proof(auth, stepUpOrgInvitePurpose(orgId))),
    addOrgDevice: async (auth: AuthContext, orgId: string, body: { deviceId: string; groupId?: string }) =>
      api().addOrgDevice(
        auth,
        orgId,
        body,
        await proof(auth, stepUpSharePurpose(body.deviceId, { kind: "org", orgId })),
      ),
    setOrgEngine: async (
      auth: AuthContext,
      orgId: string,
      deviceId: string,
      body: { memberId: string; allowed: boolean },
    ) =>
      api().setOrgEngine(
        auth,
        orgId,
        deviceId,
        body,
        await proof(auth, stepUpSharePurpose(deviceId, { kind: "engine", memberId: body.memberId })),
      ),
    createServiceToken: async (auth: AuthContext, deviceId: string, body: unknown) =>
      api().createServiceToken(
        auth,
        deviceId,
        body,
        await proof(auth, stepUpSharePurpose(deviceId, { kind: "workshop" })),
      ),
    unbindDevice: async (auth: AuthContext, deviceId: string) =>
      api().unbindDevice(auth, deviceId, await proof(auth, stepUpUnbindPurpose(deviceId))),
    exportData: async (auth: AuthContext) =>
      api().exportData(auth, await proof(auth, stepUpAccountPurpose("export"))),
    deleteAccount: async (auth: AuthContext, body: unknown) =>
      api().deleteAccount(auth, body, await proof(auth, stepUpAccountPurpose("delete"))),
    logoutAll: async (auth: AuthContext) =>
      api().logoutAll(auth, await proof(auth, stepUpAccountPurpose("logout_all"))),
    /** With a proof only for UNLOCK, ENGINE_START and ENGINE_STOP (as the app does). */
    createCommand: async (auth: AuthContext, deviceId: string, body: unknown) => {
      const raw =
        body !== null && typeof body === "object" ? (body as { command?: unknown }).command : undefined;
      const command = typeof raw === "string" ? raw : "";
      const p = STEP_UP_COMMANDS.includes(command)
        ? await proof(auth, stepUpCommandPurpose(deviceId, command))
        : undefined;
      return api().createCommand(auth, deviceId, body, p);
    },
  };
}

export type SteppedApi = ReturnType<typeof steppedApi>;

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
