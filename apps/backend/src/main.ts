import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { loadKnowledgeBase } from "@obda/diag-ai/node";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createCommandSigner } from "./adapters/command-signer.js";
import { createMqttTransport } from "./adapters/mqtt-transport.js";
import { createPgCommandStores } from "./adapters/postgres/commands.js";
import { createPgDataStores } from "./adapters/postgres/core.js";
import { createPgDeviceStores } from "./adapters/postgres/devices.js";
import { createPgKidSyncStores } from "./adapters/postgres/kid-sync.js";
import { PgStepUpStore } from "./adapters/postgres/step-up.js";
import { createSmsKeyDeriver } from "./adapters/sms-key-vault.js";
import { migrate } from "./adapters/postgres/migrations.js";
import { type PostgresHandle, openPostgres } from "./adapters/postgres/pool.js";
import { createServices } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import {
  type HttpRequestLike,
  type HttpResponseLike,
  MAX_REQUEST_BODY_BYTES,
  sendError,
  toErrorResponse,
} from "./http/http-core.js";
import { createBackground } from "./jobs/background.js";
import { AppModule } from "./nest/app.module.js";
import { jsonLogger } from "./shared/logger.js";

/**
 * HTTP server entry point: `pnpm --filter @obda/backend start`. Refuses to start in production until the
 * owner decisions it depends on are made (SMS provider, device CA, KMS); see README.md. Also starts
 * the MQTT bridge (MQTT_BRIDGE=mqtt) and the periodic jobs (SCHEDULER=interval).
 */
async function main(): Promise<void> {
  const logger = jsonLogger;
  const config = loadConfig(process.env);
  if (config.serverSecretEphemeral) {
    logger.warn("SERVER_SECRET not set: using a random one (development only; sessions end on restart)");
  }
  const kb = await loadKnowledgeBase(config.ai.kbDataDir ?? undefined);

  let postgres: PostgresHandle | null = null;
  // One pool for DATA_STORE and DEVICE_STORE (config refuses postgres devices with in-memory users).
  if (config.database.url !== null) {
    postgres = await openPostgres({ url: config.database.url, poolMax: config.database.poolMax }, (name) =>
      logger.warn("postgres idle connection error", { error: name }),
    );
    if (config.database.migrateOnStart) {
      const result = await migrate(postgres.db);
      logger.info("database migrations", { applied: result.applied.join(",") || "none" });
    }
  }
  const transport = config.mqtt.mode === "mqtt" ? await createMqttTransport(config.mqtt, logger) : null;
  const commandSigner = await createCommandSigner(config.commands.signer, config.commands.signerKeyFile);
  if (config.commands.signer === "local-dev") {
    logger.warn("COMMAND_SIGNER=local-dev: development signing key (never in production)", {
      signerKeyId: commandSigner.keyId,
    });
  }
  const smsKeyDeriver = await createSmsKeyDeriver(config.smsKeys);
  if (config.smsKeys.vault === "local-dev") {
    logger.warn("SMS_KEY_VAULT=local-dev: device root keys from a file (never in production)");
  }
  const services = createServices(config, {
    logger,
    kb,
    commandSigner,
    smsKeyDeriver,
    mqttTransport: transport,
    ...(postgres && config.dataStore === "postgres"
      ? {
          dataStores: createPgDataStores(postgres.db),
          stepUpStore: new PgStepUpStore(postgres.db),
          // Limits hold across instances and restarts (sign-in codes, commands, invites, ...).
          rateLimitDb: postgres.db,
        }
      : {}),
    ...(postgres && config.deviceStore === "postgres"
      ? {
          deviceStores: { ...createPgDeviceStores(postgres.db), ...createPgCommandStores(postgres.db) },
          // Used only with KID_SYNC=on (off by default).
          kidSyncStores: createPgKidSyncStores(postgres.db),
        }
      : {}),
  });
  const background = createBackground(services, { transport });

  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(services), {
    bodyParser: false,
    logger: ["error", "warn"],
  });
  // Helmet-equivalent headers (nosniff, no-referrer, CSP, ...) and no X-Powered-By, on every response.
  app.useSecurityHeaders();
  app.use((_req: HttpRequestLike, res: HttpResponseLike, next: () => void) => {
    // Responses carry personal data and tokens: never cache them.
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // JSON only, with a size limit. Body parser errors (too large, malformed) are answered by the error
  // middleware below with a generic code; they never reach Express' default HTML error page.
  app.useBodyParser("json", { limit: MAX_REQUEST_BODY_BYTES });
  app.use((err: unknown, _req: HttpRequestLike, res: HttpResponseLike, _next: () => void) => {
    sendError(res, toErrorResponse(err, logger));
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down", { signal });
    try {
      await background.stop();
      await app.close();
      await postgres?.end();
    } catch (err) {
      logger.error("shutdown failed", { error: err instanceof Error ? err.name : typeof err });
      process.exit(1);
    }
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void shutdown(signal));

  await app.listen(config.port, config.host);
  await background.start();
  logger.info("backend listening", {
    host: config.host,
    port: config.port,
    env: config.env,
    sms: services.sms.name,
    dataStore: config.dataStore,
    deviceStore: config.deviceStore,
    mqttBridge: config.mqtt.mode,
    commandSigner: services.signer.name,
    scheduler: background.scheduler.name,
    ai: services.ai.provider,
    kbEntries: services.ai.kbSize,
  });
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    // Problems name variables, never their values.
    jsonLogger.error("configuration refused", { problems: err.problems.join(" | ") });
  } else {
    jsonLogger.error("startup failed", { error: err instanceof Error ? err.name : typeof err });
  }
  process.exit(1);
});
