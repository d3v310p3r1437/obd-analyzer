import type { LlmClient } from "@obda/diag-ai";
import { AnthropicLlm } from "@obda/diag-ai/anthropic";
import { createMemoryRepositories } from "./adapters/memory.js";
import { AiService } from "./ai/ai-service.js";
import { createAlertNotifier } from "./adapters/alert-notifier.js";
import { createCertificateIssuer } from "./adapters/certificate-issuer.js";
import { AlertService } from "./alerts/alert-service.js";
import { createSmsSender } from "./adapters/sms.js";
import { OtpService } from "./auth/otp-service.js";
import { SessionService } from "./auth/session-service.js";
import { type AppConfig, isLoopbackHost } from "./config.js";
import type { AlertNotifier, CertificateIssuer } from "./ports/devices.js";
import type { Repositories } from "./ports/repositories.js";
import type { SmsSender } from "./ports/sms-sender.js";
import { PrivacyService } from "./privacy/privacy-service.js";
import { ReportService } from "./reports/report-service.js";
import { type Clock, systemClock } from "./shared/clock.js";
import { type ServerKeys, deriveServerKeys } from "./shared/crypto.js";
import { type Logger, silentLogger } from "./shared/logger.js";
import { RecordStore } from "./sync/record-store.js";
import { SyncService } from "./sync/sync-service.js";
import { DeviceService } from "./devices/device-service.js";
import { TelemetryService } from "./telemetry/telemetry-service.js";
import { VehicleService } from "./vehicles/vehicle-service.js";

export interface AppServices {
  config: AppConfig;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  repos: Repositories;
  sms: SmsSender;
  otp: OtpService;
  sessions: SessionService;
  vehicles: VehicleService;
  reports: ReportService;
  sync: SyncService;
  privacy: PrivacyService;
  ai: AiService;
  issuer: CertificateIssuer;
  notifier: AlertNotifier;
  devices: DeviceService;
  alerts: AlertService;
  telemetry: TelemetryService;
}

export interface CreateServicesOptions {
  clock?: Clock;
  logger?: Logger;
  /** Storage adapters. Default: in-memory (development and tests only). */
  repositories?: Repositories;
  /** SMS sender. Default: the one named by `config.smsProvider`. */
  sms?: SmsSender;
  /** DTC knowledge base (raw YAML entries, validated here). Default: empty (main.ts loads the real one). */
  kb?: { entries: readonly unknown[]; version: string };
  /** Language model for the AI assistant. Default: the one named by `config.ai.provider`, if any. */
  llm?: LlmClient;
  /** CA for device mTLS certificates. Default: the one named by `config.devices.caProvider`. */
  certificateIssuer?: CertificateIssuer;
  /** Alert delivery. Default: the one named by `config.devices.alertNotifier`. */
  alertNotifier?: AlertNotifier;
  /**
   * Device, telemetry and alert stores replacing those of `repositories` (DEVICE_STORE=postgres; main.ts
   * opens the pool and passes `createPgDeviceStores`).
   */
  deviceStores?: Pick<Repositories, "devices" | "telemetry" | "alerts">;
}

function createLlm(config: AppConfig): LlmClient | undefined {
  if (config.ai.provider !== "anthropic") return undefined;
  if (config.ai.anthropicApiKey === null) throw new Error("ANTHROPIC_API_KEY is missing");
  return new AnthropicLlm({
    apiKey: config.ai.anthropicApiKey,
    model: config.ai.model,
    effort: config.ai.effort,
  });
}

/**
 * Composition root: wires ports, adapters and services. Framework-free, so tests use the same wiring as
 * the HTTP server (src/main.ts).
 */
export function createServices(config: AppConfig, options: CreateServicesOptions = {}): AppServices {
  const clock = options.clock ?? systemClock;
  const logger = options.logger ?? silentLogger;
  const sms = options.sms ?? createSmsSender(config.smsProvider, config.env, logger);
  if (config.env === "production" && !sms.productionReady) {
    // Second line of defence after loadConfig: a dev sender may print codes and must never run in production.
    throw new Error(`SMS sender "${sms.name}" is not production-ready; refusing to start`);
  }
  if (!sms.productionReady && !isLoopbackHost(config.host) && !config.allowDevSms) {
    // A dev sender prints or keeps codes: only on a loopback host unless ALLOW_DEV_SMS=1.
    throw new Error(`SMS sender "${sms.name}" is development-only and refused on a non-loopback host`);
  }
  const keys = deriveServerKeys(config.serverSecret);
  const repos: Repositories = {
    ...(options.repositories ?? createMemoryRepositories(clock)),
    ...options.deviceStores,
  };
  if (config.deviceStore === "postgres" && options.deviceStores === undefined) {
    // Never fall back to memory silently: the operator asked for persistent telemetry.
    throw new Error("DEVICE_STORE=postgres but no PostgreSQL device stores were given");
  }
  const store = new RecordStore(repos.records, clock);
  const llm = options.llm ?? createLlm(config);
  const issuer = options.certificateIssuer ?? createCertificateIssuer(config.devices.caProvider);
  if (config.env === "production" && !issuer.productionReady) {
    // Second line of defence after loadConfig: the placeholder CA must never be relied on in production.
    throw new Error(`certificate issuer "${issuer.name}" is not production-ready; refusing to start`);
  }
  const notifier = options.alertNotifier ?? createAlertNotifier(config.devices.alertNotifier, logger);
  const vehicles = new VehicleService(store, keys);
  const devices = new DeviceService({
    devices: repos.devices,
    telemetry: repos.telemetry,
    alerts: repos.alerts,
    vehicles,
    issuer,
    limiter: repos.rateLimiter,
    keys,
    clock,
    logger,
    policy: config.devices,
  });
  const alerts = new AlertService({ alerts: repos.alerts, devices: repos.devices, notifier, clock, logger });
  const telemetry = new TelemetryService({
    devices: repos.devices,
    telemetry: repos.telemetry,
    alertStore: repos.alerts,
    alerts,
    limiter: repos.rateLimiter,
    clock,
    logger,
    policy: config.devices,
  });

  return {
    config,
    keys,
    clock,
    logger,
    repos,
    sms,
    otp: new OtpService({
      users: repos.users,
      challenges: repos.otpChallenges,
      limiter: repos.rateLimiter,
      sms,
      keys,
      clock,
      logger,
      policy: config.auth,
    }),
    sessions: new SessionService({ sessions: repos.sessions, keys, clock, logger, policy: config.auth }),
    vehicles,
    reports: new ReportService({
      store,
      shareLinks: repos.shareLinks,
      keys,
      clock,
      logger,
      policy: config.shareLinks,
    }),
    sync: new SyncService({
      store,
      records: repos.records,
      shareLinks: repos.shareLinks,
      keys,
      clock,
      logger,
    }),
    privacy: new PrivacyService({ repos, devices, clock, logger }),
    ai: new AiService({
      kbEntries: options.kb?.entries ?? [],
      kbVersion: options.kb?.version ?? "empty",
      ...(llm ? { llm } : {}),
      limiter: repos.rateLimiter,
      clock,
      logger,
      policy: {
        timeoutMs: config.ai.timeoutMs,
        maxRequestsPerUserPerHour: config.ai.maxRequestsPerUserPerHour,
      },
    }),
    issuer,
    notifier,
    devices,
    alerts,
    telemetry,
  };
}
