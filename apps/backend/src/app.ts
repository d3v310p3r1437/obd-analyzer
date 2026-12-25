import type { LlmClient } from "@obda/diag-ai";
import { AnthropicLlm } from "@obda/diag-ai/anthropic";
import { AccessService } from "./access/access-service.js";
import { ActivityService } from "./access/activity-service.js";
import { OrgService } from "./access/org-service.js";
import { createMemoryRepositories } from "./adapters/memory.js";
import type { DataStores } from "./adapters/postgres/core.js";
import { PgRateLimiter } from "./adapters/postgres/rate-limit.js";
import { AiService } from "./ai/ai-service.js";
import { createAlertNotifier } from "./adapters/alert-notifier.js";
import { createCertificateIssuer } from "./adapters/certificate-issuer.js";
import { NoCommandSigner } from "./adapters/command-signer.js";
import { CommandService } from "./commands/command-service.js";
import { KidSyncService } from "./commands/kid-sync-service.js";
import { MemoryKidSyncAuditStore, MemoryKidSyncStore } from "./adapters/memory-kid-sync.js";
import { AlertService } from "./alerts/alert-service.js";
import { createSmsSender } from "./adapters/sms.js";
import { OtpService } from "./auth/otp-service.js";
import { SessionService } from "./auth/session-service.js";
import { StepUpService } from "./auth/step-up-service.js";
import { MemoryStepUpStore } from "./adapters/memory-step-up.js";
import { NoSmsKeyDeriver } from "./adapters/sms-key-vault.js";
import type { SmsKeyDeriver } from "./ports/sms-keys.js";
import type { StepUpStore } from "./ports/step-up.js";
import { SmsKeyService } from "./smskeys/sms-key-service.js";
import { type AppConfig, isLoopbackHost } from "./config.js";
import type { CommandSigner } from "./ports/commands.js";
import type { KidSyncAuditStore, KidSyncStore } from "./ports/kid-sync.js";
import type { SmsKeyStateStore } from "./ports/sms-key-state.js";
import { MemorySmsKeyStateStore } from "./adapters/memory-sms-key-state.js";
import type { AlertNotifier, CertificateIssuer } from "./ports/devices.js";
import type { MqttTransport } from "./ports/mqtt.js";
import type { RateLimiter, Repositories } from "./ports/repositories.js";
import type { SqlClient } from "./ports/sql.js";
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
  /** Server-checked step-up for high-risk commands and the SMS key (proposal, device-provisioning §9). */
  stepUp: StepUpService;
  /** SMS fallback key (K_user) delivery; off with SMS_KEY_VAULT=none. */
  smsKeys: SmsKeyService;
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
  signer: CommandSigner;
  commands: CommandService;
  /** The broker connection shared by the MQTT bridge and the command service; null with MQTT_BRIDGE=none. */
  mqtt: MqttTransport | null;
  /** Kid table sync (command-protocol §9); null unless KID_SYNC=on. */
  kidSync: KidSyncService | null;
  /** Sharing a device with other people (docs/specs/access-control.md). */
  access: AccessService;
  /** Fleets and workshops (docs/specs/access-control.md §6). */
  orgs: OrgService;
  /** The car owner's activity feed: what shared users and fleet members did with the car. */
  activity: ActivityService;
  /** Every service's rate limiter (the retention job drops ended windows). */
  rateLimiter: RateLimiter;
}

export interface CreateServicesOptions {
  clock?: Clock;
  logger?: Logger;
  /** Storage adapters. Default: in-memory (development and tests only). */
  repositories?: Repositories;
  /**
   * User, login, session, record and share-link stores replacing those of `repositories` (DATA_STORE=postgres;
   * main.ts opens the pool and passes `createPgDataStores`). The rate limiter follows `rateLimitDb`.
   */
  dataStores?: DataStores;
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
  deviceStores?: Pick<Repositories, "devices" | "telemetry" | "alerts"> &
    Partial<Pick<Repositories, "commands" | "commandAudit">>;
  /**
   * Signs remote commands. Default: none (503 signer_not_configured). main.ts passes the one named by
   * `config.commands.signer` (`createCommandSigner`, which reads the key file).
   */
  commandSigner?: CommandSigner;
  /** Broker connection for publishing commands (main.ts creates it when MQTT_BRIDGE=mqtt). Default: none. */
  mqttTransport?: MqttTransport | null;
  /** Step-up keys and challenges. Default: in memory; DATA_STORE=postgres needs the PostgreSQL one. */
  stepUpStore?: StepUpStore;
  /** Device root key vault for SMS keys. Default: none. main.ts passes `createSmsKeyDeriver(config.smsKeys)`. */
  smsKeyDeriver?: SmsKeyDeriver;
  /**
   * Kid sync state and audit (KID_SYNC=on). Default: in-memory, refused in production. main.ts passes the
   * PostgreSQL ones with DEVICE_STORE=postgres.
   */
  kidSyncStores?: { store: KidSyncStore; audit: KidSyncAuditStore };
  /**
   * SMS key generations and grant floors (lost phone, command-protocol §2). Default: in memory, refused in
   * production while SMS keys are delivered. main.ts passes the PostgreSQL one with DEVICE_STORE=postgres.
   */
  smsKeyStateStore?: SmsKeyStateStore;
  /**
   * Database for the rate limiter shared by all instances (DATA_STORE=postgres: main.ts passes its pool).
   * Default: the limiter of `repositories`, kept in this process's memory.
   */
  rateLimitDb?: SqlClient;
}

/**
 * The SMS key state store: the given one, else in memory. Production refuses the in-memory one while SMS keys
 * are delivered: a forgotten generation would bring a lost phone's key back to life after a restart.
 */
export function smsKeyStateStoreFor(
  config: Pick<AppConfig, "env">,
  deriver: Pick<SmsKeyDeriver, "enabled">,
  given: SmsKeyStateStore | undefined,
): SmsKeyStateStore {
  if (given !== undefined) return given;
  if (config.env === "production" && deriver.enabled) {
    throw new Error("SMS keys in production need a persistent SMS key state store (DEVICE_STORE=postgres)");
  }
  return new MemorySmsKeyStateStore();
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
    ...options.dataStores,
    ...options.deviceStores,
  };
  if (options.rateLimitDb !== undefined) {
    repos.rateLimiter = new PgRateLimiter(options.rateLimitDb, keys.rateLimit, clock);
  }
  if (config.dataStore === "postgres" && options.dataStores === undefined) {
    // Never fall back to memory silently: the operator asked for persistent accounts and sessions.
    throw new Error("DATA_STORE=postgres but no PostgreSQL data stores were given");
  }
  if (
    config.deviceStore === "postgres" &&
    (options.deviceStores?.commands === undefined || options.deviceStores.commandAudit === undefined)
  ) {
    // Never fall back to memory silently: the operator asked for persistent telemetry, commands and audit.
    throw new Error("DEVICE_STORE=postgres but no PostgreSQL device and command stores were given");
  }
  const store = new RecordStore(repos.records, clock);
  const llm = options.llm ?? createLlm(config);
  const issuer = options.certificateIssuer ?? createCertificateIssuer(config.devices.caProvider);
  if (config.env === "production" && !issuer.productionReady) {
    // Second line of defence after loadConfig: the placeholder CA must never be relied on in production.
    throw new Error(`certificate issuer "${issuer.name}" is not production-ready; refusing to start`);
  }
  const notifier = options.alertNotifier ?? createAlertNotifier(config.devices.alertNotifier, logger);
  const signer = options.commandSigner ?? new NoCommandSigner();
  if (signer.name !== config.commands.signer) {
    // Never run with another signer than the one configured (e.g. local-dev asked for, none wired).
    throw new Error(`COMMAND_SIGNER=${config.commands.signer} but the "${signer.name}" signer was given`);
  }
  if (config.env === "production" && !signer.productionReady) {
    // Second line of defence after loadConfig: a development key must never sign production commands.
    throw new Error(`command signer "${signer.name}" is not production-ready; refusing to start`);
  }
  const mqtt = options.mqttTransport ?? null;
  if (config.dataStore === "postgres" && options.stepUpStore === undefined) {
    // Enrolled step-up keys must outlive a restart and be shared between instances.
    throw new Error("DATA_STORE=postgres but no PostgreSQL step-up store was given");
  }
  const stepUp = new StepUpService({
    store: options.stepUpStore ?? new MemoryStepUpStore(),
    limiter: repos.rateLimiter,
    clock,
    logger,
    policy: config.stepUp,
  });
  const smsKeyDeriver = options.smsKeyDeriver ?? new NoSmsKeyDeriver();
  if (smsKeyDeriver.name !== config.smsKeys.vault) {
    throw new Error(`SMS_KEY_VAULT=${config.smsKeys.vault} but the "${smsKeyDeriver.name}" vault was given`);
  }
  if (config.env === "production" && !smsKeyDeriver.productionReady) {
    throw new Error(`SMS key vault "${smsKeyDeriver.name}" is not production-ready; refusing to start`);
  }
  const smsKeyState = smsKeyStateStoreFor(config, smsKeyDeriver, options.smsKeyStateStore);
  const access = new AccessService({
    store: repos.access,
    audit: repos.accessAudit,
    devices: repos.devices,
    telemetry: repos.telemetry,
    records: store,
    limiter: repos.rateLimiter,
    keys,
    clock,
    logger,
    policy: config.access,
  });
  const orgs = new OrgService({
    store: repos.orgs,
    audit: repos.orgAudit,
    devices: repos.devices,
    telemetry: repos.telemetry,
    records: store,
    limiter: repos.rateLimiter,
    keys,
    clock,
    logger,
    policy: config.orgs,
    slots: access,
  });
  access.attachOrgs(orgs);
  const kidSync = createKidSync(config, options, {
    repos,
    signer,
    mqtt,
    keys,
    clock,
    logger,
    access,
    smsKeyState,
  });
  if (kidSync !== null) {
    access.attachKidSync(kidSync);
    orgs.attachKidSync(kidSync);
  }
  const vehicles = new VehicleService(store, keys);
  const devices = new DeviceService({
    devices: repos.devices,
    telemetry: repos.telemetry,
    alerts: repos.alerts,
    commands: repos.commands,
    vehicles,
    issuer,
    limiter: repos.rateLimiter,
    keys,
    clock,
    logger,
    policy: config.devices,
    ...(kidSync === null ? {} : { kidSync }),
    ownership: {
      ownershipEnded: async (deviceId, bindingId, reason) => {
        await access.ownershipEnded(deviceId, bindingId, reason);
        await orgs.ownershipEnded(deviceId, bindingId, reason);
      },
    },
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
    stepUp,
    smsKeys: new SmsKeyService({
      devices: repos.devices,
      deriver: smsKeyDeriver,
      stepUp,
      limiter: repos.rateLimiter,
      keys,
      clock,
      logger,
      policy: config.smsKeys,
      state: smsKeyState,
      ...(kidSync === null ? {} : { kidSync }),
    }),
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
    privacy: new PrivacyService({ repos, devices, access, orgs, clock, logger }),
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
    signer,
    commands: new CommandService({
      commands: repos.commands,
      audit: repos.commandAudit,
      devices: repos.devices,
      signer,
      transport: mqtt,
      limiter: repos.rateLimiter,
      keys,
      clock,
      logger,
      policy: config.commands,
      access,
      smsKeys: smsKeyState,
      ...(kidSync === null ? {} : { kidSync }),
    }),
    mqtt,
    kidSync,
    access,
    orgs,
    activity: new ActivityService({
      devices: repos.devices,
      commandAudit: repos.commandAudit,
      accessAudit: repos.accessAudit,
      orgAudit: repos.orgAudit,
      access: repos.access,
      orgs: repos.orgs,
    }),
    rateLimiter: repos.rateLimiter,
  };
}

/**
 * KID_SYNC=on: the kid table sync, which needs a signer that can sign kid tables and a broker connection.
 * Refuses to start without them rather than run with an unsynced (always DENIED UNKNOWN_KID) fleet silently,
 * and refuses the in-memory state in production (a lost version history would only cost resends, but a
 * multi-instance deployment needs one shared store): there it needs the PostgreSQL stores.
 */
function createKidSync(
  config: AppConfig,
  options: CreateServicesOptions,
  deps: {
    repos: Repositories;
    signer: CommandSigner;
    mqtt: MqttTransport | null;
    keys: ServerKeys;
    clock: Clock;
    logger: Logger;
    access: AccessService;
    smsKeyState: SmsKeyStateStore;
  },
): KidSyncService | null {
  const policy = config.commands.kidSync;
  if (!policy.enabled) return null;
  if (deps.mqtt === null) throw new Error("KID_SYNC=on needs a broker connection (MQTT_BRIDGE=mqtt)");
  if (deps.signer.keyId === null || deps.signer.signKidTable === undefined) {
    throw new Error(`KID_SYNC=on but the "${deps.signer.name}" signer cannot sign kid tables`);
  }
  if (config.env === "production" && options.kidSyncStores === undefined) {
    throw new Error("KID_SYNC=on needs a persistent kid sync store in production (DEVICE_STORE=postgres)");
  }
  const stores = options.kidSyncStores ?? {
    store: new MemoryKidSyncStore(),
    audit: new MemoryKidSyncAuditStore(),
  };
  return new KidSyncService({
    store: stores.store,
    audit: stores.audit,
    devices: deps.repos.devices,
    signer: deps.signer,
    transport: deps.mqtt,
    limiter: deps.repos.rateLimiter,
    keys: deps.keys,
    clock: deps.clock,
    logger: deps.logger,
    policy,
    shares: deps.access,
    smsKeys: deps.smsKeyState,
    counters: deps.repos.commands,
  });
}
