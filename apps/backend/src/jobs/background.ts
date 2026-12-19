import type { AppServices } from "../app.js";
import type { JobsConfig } from "../config.js";
import type { MqttTransport } from "../ports/mqtt.js";
import { MqttBridge } from "../telemetry/mqtt-bridge.js";
import { IntervalScheduler, type Job, NoopScheduler, type Scheduler } from "./scheduler.js";

export function createScheduler(config: JobsConfig, services: Pick<AppServices, "logger">): Scheduler {
  return config.scheduler === "interval" ? new IntervalScheduler(services.logger) : new NoopScheduler();
}

/** The periodic jobs of the telematics backend (P3-06). */
export function deviceJobs(
  services: Pick<AppServices, "alerts" | "telemetry" | "logger">,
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
      run: () => services.telemetry.purgeExpired(),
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
  /** Broker connection; null or absent = no bridge. main.ts creates it when MQTT_BRIDGE=mqtt. */
  transport?: MqttTransport | null;
  /** Default: the one named by `config.jobs.scheduler`. */
  scheduler?: Scheduler;
}

/** Wires the MQTT bridge and the periodic jobs to the services (src/main.ts starts and stops it). */
export function createBackground(services: AppServices, options: BackgroundOptions = {}): Background {
  const { config } = services;
  const transport = options.transport ?? null;
  const bridge =
    transport === null
      ? null
      : new MqttBridge({
          transport,
          ingest: services.telemetry,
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
