/**
 * Ports for T2 telematics devices (PLAN §5.2, §6.6): the device registry, telemetry storage, alerts, the
 * certificate authority that signs per-device mTLS certificates, and alert delivery. The in-memory adapters
 * (src/adapters/memory-devices.ts) implement the storage ports for tests and local development; the
 * PostgreSQL/TimescaleDB adapters (src/adapters/postgres/) for DEVICE_STORE=postgres. A real CA and push/SMS
 * wait for owner decisions (docs/OWNER-ACTIONS.md).
 */

/** Device power states, as in PLAN §5.2 and firmware/components/power (`obda_power_state_t`). */
export const POWER_STATES = ["DRIVING", "STANDBY", "SLEEP", "LOW_BATT", "CUTOFF"] as const;
export type PowerState = (typeof POWER_STATES)[number];

/** `active`: may be claimed and may send telemetry. `suspended`/`retired`: refused everywhere. */
export const DEVICE_STATUSES = ["active", "suspended", "retired"] as const;
export type DeviceStatus = (typeof DEVICE_STATUSES)[number];

/** Metadata of the device's current mTLS certificate. The certificate and its key are not stored here. */
export interface DeviceCertificateInfo {
  serialNumber: string;
  /** SHA-256 of the DER certificate, lower-case hex, as reported by the CA. */
  fingerprintSha256: string;
  notBefore: number;
  notAfter: number;
  issuedAt: number;
}

/**
 * One period of ownership: a user bound the device to one of their vehicles. Telemetry and alerts belong
 * to the binding, so after an unbind or transfer the next owner never sees the previous owner's data.
 */
export interface DeviceBinding {
  /** Random UUID of this ownership period. */
  id: string;
  userId: string;
  /** Client UUID of the user's vehicle record. */
  vehicleId: string;
  /** SECURITY.md §6: location is kept only with the owner's explicit consent. */
  locationConsent: boolean;
  claimedAt: number;
}

export interface DeviceRecord {
  /** Device id from the factory, e.g. "OBDA0000000001" (command-protocol §6.2 charset). Also the cert CN. */
  id: string;
  hardwareRev: string;
  firmwareVersion: string;
  status: DeviceStatus;
  /** HMAC(device claim key, device id, normalized claim code). The printed code itself is never stored. */
  claimCodeHash: string;
  /** Wrong claim codes since the last success or lock. */
  claimFailures: number;
  /** While set and in the future, every claim of this device is refused without checking the code. */
  claimLockedUntil: number | null;
  binding: DeviceBinding | null;
  /**
   * SECURITY.md §4: bumped on every change of owner, so user keys (kid) of the previous owner are invalid.
   * Pushing the REVOKE to the device is the command service's job (P4).
   */
  keyEpoch: number;
  certificate: DeviceCertificateInfo | null;
  createdAt: number;
  updatedAt: number;
  /** Last accepted telemetry or event (server time). */
  lastSeenAt: number | null;
  /** Starts at 1, +1 on every change except `touch`. Optimistic concurrency. */
  version: number;
}

export interface DeviceRepository {
  get(id: string): Promise<DeviceRecord | null>;
  /** Inserts the device; false (and nothing stored) if a device with this id exists. */
  create(device: DeviceRecord): Promise<boolean>;
  /** Stores `next` only if the stored version is still `expectedVersion`; false when another writer won. */
  compareAndSet(next: DeviceRecord, expectedVersion: number): Promise<boolean>;
  /** Devices currently bound to the user, ordered by id. */
  listByUser(userId: string): Promise<DeviceRecord[]>;
  /** Bound devices with id > afterId, ordered by id, at most `limit` (the offline sweep pages with this). */
  listBound(afterId: string | null, limit: number): Promise<DeviceRecord[]>;
  /** Sets lastSeenAt without a version change (called for every accepted message). */
  touch(id: string, at: number): Promise<void>;
}

export interface TelemetryPoint {
  deviceId: string;
  bindingId: string;
  /** Server-assigned, strictly increasing: the tie-breaker for equal timestamps and the paging cursor. */
  seq: number;
  /** Device time of the sample (ms). */
  ts: number;
  /** Server time the message was accepted (ms). */
  receivedAt: number;
  powerState: PowerState;
  batteryMv: number;
  ignition: boolean;
  /** 1e-7 degrees (firmware `obda_gnss_fix_t`). Null without a fix or without location consent. */
  latE7: number | null;
  lonE7: number | null;
  speedKmh: number | null;
  /** Stored DTCs as read by the device; null when not read in this sample. */
  dtcs: string[] | null;
  /** IMU motion flag (LIS2DH12 wake). */
  motion: boolean | null;
  coolantC: number | null;
}

export type NewTelemetryPoint = Omit<TelemetryPoint, "seq">;

export interface TelemetryRangeQuery {
  deviceId: string;
  bindingId: string;
  /** Inclusive lower bound of `ts`. */
  from: number;
  /** Exclusive upper bound of `ts`. */
  to: number;
  /** Continue after this point (ascending order by ts, then seq). */
  after: { ts: number; seq: number } | null;
  limit: number;
}

export interface TelemetryStore {
  append(point: NewTelemetryPoint): Promise<TelemetryPoint>;
  /** Point with the greatest (ts, seq) of the binding. */
  latest(deviceId: string, bindingId: string): Promise<TelemetryPoint | null>;
  /** Ascending by (ts, seq). */
  range(query: TelemetryRangeQuery): Promise<TelemetryPoint[]>;
  /** Removes latitude/longitude from every point of the binding (consent withdrawn). */
  clearLocation(deviceId: string, bindingId: string): Promise<void>;
  deleteBinding(deviceId: string, bindingId: string): Promise<void>;
  /** Retention: deletes points with ts < cutoff; returns how many. */
  deleteOlderThan(cutoff: number): Promise<number>;
}

export const ALERT_TYPES = [
  "battery_low",
  "battery_cutoff",
  "battery_disconnected",
  "motion_while_parked",
  "new_dtc",
  "overheat",
  "device_offline",
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];
export type AlertSeverity = "info" | "warning" | "critical";

/** Rule-specific facts. Never a location: an alert may be delivered through channels without consent. */
export interface AlertDetails {
  batteryMv?: number;
  coolantC?: number;
  speedKmh?: number;
  codes?: string[];
  lastSeenAt?: number;
}

export interface AlertRecord {
  id: string;
  deviceId: string;
  bindingId: string;
  userId: string;
  vehicleId: string;
  type: AlertType;
  severity: AlertSeverity;
  /** When it happened (device time for telemetry rules, server time for the offline rule). */
  at: number;
  createdAt: number;
  details: AlertDetails;
}

export type BatteryLevel = "ok" | "low" | "cutoff";

/** What the alert rules remember between messages of one binding. */
export interface AlertState {
  battery: BatteryLevel;
  overheat: boolean;
  /** Last DTC set read by the device (sorted); null until one was read. */
  dtcs: string[] | null;
  lastMotionAlertAt: number | null;
  /** Device time of the newest evaluated sample; older (backfilled) samples are stored but not evaluated. */
  lastTs: number | null;
  /** Server time of the last accepted message. */
  lastReceivedAt: number | null;
  lastPowerState: PowerState | null;
  /** An offline (or last-gasp) alert was raised and no message has arrived since. */
  offlineAlerted: boolean;
}

export interface AlertStore {
  getState(deviceId: string, bindingId: string): Promise<AlertState | null>;
  putState(deviceId: string, bindingId: string, state: AlertState): Promise<void>;
  append(alert: AlertRecord): Promise<void>;
  /** Newest first, at most `limit`. */
  list(deviceId: string, bindingId: string, limit: number): Promise<AlertRecord[]>;
  deleteBinding(deviceId: string, bindingId: string): Promise<void>;
  /** Retention: deletes alerts with createdAt < cutoff; returns how many. */
  deleteOlderThan(cutoff: number): Promise<number>;
}

export interface CertificateRequest {
  deviceId: string;
  /**
   * PKCS#10 CSR in PEM. The device generates its key pair itself (secure element / encrypted NVS); the
   * private key never leaves the device. The CA checks the CSR signature and that CN = deviceId.
   */
  csrPem: string;
}

export interface IssuedCertificate {
  certificatePem: string;
  serialNumber: string;
  fingerprintSha256: string;
  notBefore: number;
  notAfter: number;
}

/**
 * Signs per-device X.509 client certificates for mTLS to EMQX (docs/specs/device-provisioning.md). The CA
 * key lives in a KMS/HSM or a managed private CA, never in this process; implementations call it.
 */
export interface CertificateIssuer {
  readonly name: string;
  /** False for placeholders; production refuses to start with one. */
  readonly productionReady: boolean;
  issue(request: CertificateRequest): Promise<IssuedCertificate>;
  revoke(serialNumber: string, reason: "superseded" | "device_retired" | "compromised"): Promise<void>;
}

/** Delivers an alert to the owner (push, SMS ...). Called after the alert is stored; failures are logged. */
export interface AlertNotifier {
  readonly name: string;
  notify(alert: AlertRecord): Promise<void>;
}
