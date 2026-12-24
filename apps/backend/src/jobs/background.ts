import type { AppServices } from "../app.js";
import type { JobsConfig } from "../config.js";
import type { MqttTransport } from "../ports/mqtt.js";
import { MqttBridge } from "../telemetry/mqtt-bridge.js";
import { IntervalScheduler, type Job, NoopScheduler, type Scheduler } from "./scheduler.js";

/** Ended sessions (with their tokens and step-up keys) and share links are kept this long, then deleted. */
export const ENDED_RECORD_RETENTION_MS = 30 * 24 * 3_600_000;

export function createScheduler(config: JobsConfig, services: Pick<AppServices, "logger">): Scheduler {
  return config.scheduler === "interval" ? new IntervalScheduler(services.logger) : new NoopScheduler();
}

/**
 * The periodic jobs of the telematics backend (P3-06), the command service (P4-01), device shares and login
 * retention.
 */
export function deviceJobs(
  services: Pick<
    AppServices,
    | "alerts"
    | "telemetry"
    | "commands"
    | "otp"
    | "stepUp"
    | "sessions"
    | "reports"
    | "access"
    | "orgs"
    | "rateLimiter"
    | "logger"
  >,
  config: JobsConfig,
  bridge: MqttBridge | null,
): Job[] {
  const jobs: Job[] = [
    {
      name: "offline-sweep",
      intervalMs: config.offlineSweepIntervalMs,
      run: async () => {
        const raised = await services.alerts.sweepOffline();
        if (raised.length > 0) services.logger.info("offline sweep", { alerts: raised.length });
      },
    },
    {
      name: "retention-purge",
      intervalMs: config.retentionPurgeIntervalMs,
      // Soon after start too, so a service restarted more often than daily still purges.
      firstRunAfterMs: Math.min(config.retentionPurgeIntervalMs, 60_000),
      run: async () => {
        await services.telemetry.purgeExpired();
        await services.commands.purgeExpired();
        await services.otp.purgeStale();
        await services.stepUp.purgeExpired();
        await services.rateLimiter.purgeExpired();
        // Revoked or ended sessions and share links: 30 days for the user's own session list, then gone.
        await services.stepUp.forgetSessions(await services.sessions.purgeEnded(ENDED_RECORD_RETENTION_MS));
        await services.reports.purgeEndedLinks(ENDED_RECORD_RETENTION_MS);
      },
    },
    {
      name: "command-expiry",
      intervalMs: config.commandExpiryIntervalMs,
      run: async () => {
        const expired = await services.commands.expireStale();
        if (expired > 0) services.logger.info("command expiry", { expired });
      },
    },
    {
      // Shares past their end date leave the devices' kid tables (the API refuses them from that moment).
      name: "access-expiry",
      intervalMs: config.commandExpiryIntervalMs,
      run: async () => {
        await services.access.expireDue();
        // Workshop service links past their end (they hold no key: nothing to sync).
        await services.orgs.expireDue();
      },
    },
  ];
  if (bridge !== null) {
    jobs.push({
      name: "mqtt-bridge-stats",
      intervalMs: config.bridgeStatsIntervalMs,
      run: async () => bridge.logStats(),
    });
  }
  return jobs;
}

export interface Background {
  /** Null with MQTT_BRIDGE=none. */
  bridge: MqttBridge | null;
  scheduler: Scheduler;
  jobs: readonly Job[];
  /** Connects the bridge (fails if the broker or a subscription is refused), then starts the jobs. */
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface BackgroundOptions {
  /**
   * Broker connection; null = no bridge. Default: the services' own (`services.mqtt`), which main.ts creates
   * when MQTT_BRIDGE=mqtt.
   */
  transport?: MqttTransport | null;
  /** Default: the one named by `config.jobs.scheduler`. */
  scheduler?: Scheduler;
}

/** Wires the MQTT bridge and the periodic jobs to the services (src/main.ts starts and stops it). */
export function createBackground(services: AppServices, options: BackgroundOptions = {}): Background {
  const { config } = services;
  const transport = options.transport === undefined ? services.mqtt : options.transport;
  const bridge =
    transport === null
      ? null
      : new MqttBridge({
          transport,
          ingest: services.telemetry,
          commands: services.commands,
          ...(services.kidSync === null ? {} : { kidSync: services.kidSync }),
          clock: services.clock,
          logger: services.logger,
          options: { sharedGroup: "obda", maxInFlight: config.mqtt.maxInFlight },
        });
  const scheduler = options.scheduler ?? createScheduler(config.jobs, services);
  const jobs = deviceJobs(services, config.jobs, bridge);
  return {
    bridge,
    scheduler,
    jobs,
    async start() {
      if (bridge !== null) await bridge.start();
      scheduler.start(jobs);
    },
    async stop() {
      await scheduler.stop();
      if (bridge !== null) await bridge.stop();
    },
  };
}
