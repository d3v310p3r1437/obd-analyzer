import type {
  AlertRecord,
  AlertState,
  AlertStore,
  DeviceRecord,
  DeviceRepository,
  NewTelemetryPoint,
  TelemetryPoint,
  TelemetryRangeQuery,
  TelemetryStore,
} from "../ports/devices.js";

/**
 * In-memory device, telemetry and alert stores for tests and local development ONLY (data is lost on
 * restart). Production refuses to start with the in-memory data store (src/config.ts). Values are copied
 * on the way in and out, as with a real database.
 */

const copy = <T>(value: T): T => structuredClone(value);
const bindingKey = (deviceId: string, bindingId: string) => `${deviceId}\u0000${bindingId}`;

export class MemoryDeviceRepository implements DeviceRepository {
  private readonly devices = new Map<string, DeviceRecord>();

  async get(id: string): Promise<DeviceRecord | null> {
    const d = this.devices.get(id);
    return d ? copy(d) : null;
  }

  async create(device: DeviceRecord): Promise<boolean> {
    if (this.devices.has(device.id)) return false;
    this.devices.set(device.id, copy(device));
    return true;
  }

  async compareAndSet(next: DeviceRecord, expectedVersion: number): Promise<boolean> {
    const current = this.devices.get(next.id);
    if (!current || current.version !== expectedVersion) return false;
    this.devices.set(next.id, copy(next));
    return true;
  }

  async listByUser(userId: string): Promise<DeviceRecord[]> {
    return [...this.devices.values()]
      .filter((d) => d.binding?.userId === userId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(copy);
  }

  async listBound(afterId: string | null, limit: number): Promise<DeviceRecord[]> {
    return [...this.devices.values()]
      .filter((d) => d.binding !== null && (afterId === null || d.id > afterId))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit)
      .map(copy);
  }

  async touch(id: string, at: number): Promise<void> {
    const d = this.devices.get(id);
    if (d) d.lastSeenAt = Math.max(d.lastSeenAt ?? 0, at);
  }

  /** Test helper: every stored device. */
  dump(): DeviceRecord[] {
    return [...this.devices.values()].map(copy);
  }
}

const byTsSeq = (a: TelemetryPoint, b: TelemetryPoint) => a.ts - b.ts || a.seq - b.seq;

export class MemoryTelemetryStore implements TelemetryStore {
  private points: TelemetryPoint[] = [];
  private seq = 0;

  async append(point: NewTelemetryPoint): Promise<TelemetryPoint> {
    this.seq += 1;
    const stored: TelemetryPoint = { ...copy(point), seq: this.seq };
    this.points.push(stored);
    return copy(stored);
  }

  async latest(deviceId: string, bindingId: string): Promise<TelemetryPoint | null> {
    let best: TelemetryPoint | null = null;
    for (const p of this.points) {
      if (p.deviceId !== deviceId || p.bindingId !== bindingId) continue;
      if (best === null || byTsSeq(p, best) > 0) best = p;
    }
    return best ? copy(best) : null;
  }

  async range(q: TelemetryRangeQuery): Promise<TelemetryPoint[]> {
    const after = q.after;
    return this.points
      .filter(
        (p) =>
          p.deviceId === q.deviceId &&
          p.bindingId === q.bindingId &&
          p.ts >= q.from &&
          p.ts < q.to &&
          (after === null || p.ts > after.ts || (p.ts === after.ts && p.seq > after.seq)),
      )
      .sort(byTsSeq)
      .slice(0, q.limit)
      .map(copy);
  }

  async clearLocation(deviceId: string, bindingId: string): Promise<void> {
    for (const p of this.points) {
      if (p.deviceId === deviceId && p.bindingId === bindingId) {
        p.latE7 = null;
        p.lonE7 = null;
      }
    }
  }

  async deleteBinding(deviceId: string, bindingId: string): Promise<void> {
    this.points = this.points.filter((p) => p.deviceId !== deviceId || p.bindingId !== bindingId);
  }

  async deleteOlderThan(cutoff: number): Promise<number> {
    const before = this.points.length;
    this.points = this.points.filter((p) => p.ts >= cutoff);
    return before - this.points.length;
  }

  /** Test helper: every stored point. */
  dump(): TelemetryPoint[] {
    return this.points.map(copy);
  }
}

export class MemoryAlertStore implements AlertStore {
  private readonly states = new Map<string, AlertState>();
  private alerts: AlertRecord[] = [];

  async getState(deviceId: string, bindingId: string): Promise<AlertState | null> {
    const s = this.states.get(bindingKey(deviceId, bindingId));
    return s ? copy(s) : null;
  }

  async putState(deviceId: string, bindingId: string, state: AlertState): Promise<void> {
    this.states.set(bindingKey(deviceId, bindingId), copy(state));
  }

  async append(alert: AlertRecord): Promise<void> {
    this.alerts.push(copy(alert));
  }

  async list(deviceId: string, bindingId: string, limit: number): Promise<AlertRecord[]> {
    return this.alerts
      .filter((a) => a.deviceId === deviceId && a.bindingId === bindingId)
      .reverse()
      .slice(0, limit)
      .map(copy);
  }

  async deleteBinding(deviceId: string, bindingId: string): Promise<void> {
    this.states.delete(bindingKey(deviceId, bindingId));
    this.alerts = this.alerts.filter((a) => a.deviceId !== deviceId || a.bindingId !== bindingId);
  }

  async deleteOlderThan(cutoff: number): Promise<number> {
    const before = this.alerts.length;
    this.alerts = this.alerts.filter((a) => a.createdAt >= cutoff);
    return before - this.alerts.length;
  }

  /** Test helper: every stored alert, oldest first. */
  dump(): AlertRecord[] {
    return this.alerts.map(copy);
  }
}
