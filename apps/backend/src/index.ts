/**
 * Public API of @obda/backend (framework-free). The NestJS HTTP layer lives in src/nest/ and is started by
 * src/main.ts; it is not exported here so that importing this package never loads NestJS.
 */
export const PACKAGE_NAME = "@obda/backend";

export { type AppServices, type CreateServicesOptions, createServices } from "./app.js";
export {
  type AppConfig,
  type AuthPolicy,
  type CommandClass,
  type CommandPolicy,
  type CommandSignerName,
  type DatabaseConfig,
  type DevicePolicy,
  type DeviceStoreName,
  type JobsConfig,
  type KidSyncPolicy,
  type MqttBridgeConfig,
  type ShareLinkPolicy,
  type SmsProviderName,
  ConfigError,
  COMMAND_CLASSES,
  DEFAULT_AUTH_POLICY,
  DEFAULT_COMMAND_POLICY,
  DEFAULT_DEVICE_POLICY,
  DEFAULT_SHARE_LINK_POLICY,
  loadConfig,
} from "./config.js";
export * from "./ports/records.js";
export type * from "./ports/repositories.js";
export type { SmsSender } from "./ports/sms-sender.js";
export * from "./ports/devices.js";
export * from "./ports/commands.js";
export * from "./ports/kid-sync.js";
export * from "./adapters/memory.js";
export * from "./adapters/memory-devices.js";
export * from "./adapters/memory-commands.js";
export * from "./adapters/memory-kid-sync.js";
export * from "./adapters/command-signer.js";
export * from "./adapters/certificate-issuer.js";
export * from "./adapters/alert-notifier.js";
export type * from "./ports/sql.js";
export type * from "./ports/mqtt.js";
export * from "./adapters/postgres/devices.js";
export * from "./adapters/postgres/commands.js";
export * from "./adapters/postgres/core.js";
export * from "./adapters/postgres/migrations.js";
export * from "./adapters/postgres/pool.js";
export * from "./adapters/mqtt-transport.js";
export { ConsoleSmsSender, type OutboxMessage, OutboxSmsSender, createSmsSender } from "./adapters/sms.js";
export * from "./auth/otp-service.js";
export * from "./auth/session-service.js";
export * from "./vehicles/vehicle-service.js";
export * from "./reports/report-service.js";
export * from "./sync/record-store.js";
export * from "./sync/sync-service.js";
export * from "./privacy/privacy-service.js";
export * from "./devices/claim-code.js";
export * from "./devices/device-service.js";
export * from "./telemetry/schema.js";
export * from "./telemetry/telemetry-service.js";
export * from "./telemetry/timescale.js";
export * from "./alerts/rules.js";
export * from "./alerts/alert-service.js";
export * from "./commands/schema.js";
export * from "./commands/command-service.js";
export * from "./commands/kid-sync-service.js";
export * from "./telemetry/mqtt-bridge.js";
export * from "./jobs/scheduler.js";
export * from "./jobs/background.js";
export * from "./http/api.js";
export * from "./http/http-core.js";
export { ApiError } from "./shared/errors.js";
export { type Clock, ManualClock, systemClock } from "./shared/clock.js";
export { type Logger, type LogFields, jsonLogger, silentLogger } from "./shared/logger.js";
export { maskPhone, parsePhone } from "./shared/phone.js";
export { scrubVins } from "./shared/vin.js";
