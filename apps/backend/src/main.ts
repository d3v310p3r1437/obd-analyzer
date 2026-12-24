import "reflect-metadata";
import { loadKnowledgeBase } from "@obda/diag-ai/node";
import { createCommandSigner } from "./adapters/command-signer.js";
import { createMqttTransport } from "./adapters/mqtt-transport.js";
import { createPgCommandStores } from "./adapters/postgres/commands.js";
import { createPgDataStores } from "./adapters/postgres/core.js";
import { createPgDeviceStores } from "./adapters/postgres/devices.js";
import { createPgKidSyncStores } from "./adapters/postgres/kid-sync.js";
import { PgSmsKeyStateStore } from "./adapters/postgres/sms-key-state.js";
import { PgStepUpStore } from "./adapters/postgres/step-up.js";
import { createSmsKeyDeriver } from "./adapters/sms-key-vault.js";
import { migrate } from "./adapters/postgres/migrations.js";
import { type PostgresHandle, openPostgres } from "./adapters/postgres/pool.js";
import { createServices } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { createBackground } from "./jobs/background.js";
import { createHttpApp } from "./nest/http-app.js";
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
  if (config.pilot) {
    logger.warn(
      "PILOT_MODE: free-cloud pilot; sign-in codes are printed to this host's logs (never production)",
    );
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
      logger.info("database migrations", {
        applied: result.applied.join(",") || "none",
        withoutExtension: result.withoutExtension.join(",") || "none",
      });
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
          smsKeyStateStore: new PgSmsKeyStateStore(postgres.db),
        }
      : {}),
  });
  const background = createBackground(services, { transport });

  const app = await createHttpApp(services);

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
    pilot: config.pilot,
    corsOrigins: config.corsAllowedOrigins.length,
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
