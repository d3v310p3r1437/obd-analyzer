import type { BleCharacteristicInfo, BleLink } from "../../src/ble/index.js";

/** In-memory BleLink: records writes, lets tests push notifications and trigger disconnects. */
export class FakeLink implements BleLink {
  readonly writes: { char: string; data: Uint8Array; withResponse: boolean }[] = [];
  connected = false;
  connectAttempts = 0;
  failConnects = 0;
  mtu = 23;
  private notify: ((data: Uint8Array) => void) | undefined;
  private notifyError: ((e: Error) => void) | undefined;
  private disconnectCb: (() => void) | undefined;
  /** Called after each write so tests can answer like an adapter. */
  onWrite?: (data: Uint8Array) => void;

  constructor(readonly chars: BleCharacteristicInfo[]) {}

  async connect(): Promise<void> {
    this.connectAttempts++;
    if (this.failConnects > 0) {
      this.failConnects--;
      throw new Error("connect failed");
    }
    this.connected = true;
  }

  async discover(): Promise<BleCharacteristicInfo[]> {
    return this.chars;
  }

  async requestMtu(_deviceId: string, mtu: number): Promise<number> {
    this.mtu = Math.min(mtu, 185);
    return this.mtu;
  }

  async write(
    _deviceId: string,
    _service: string,
    char: string,
    data: Uint8Array,
    withResponse: boolean,
  ): Promise<void> {
    if (!this.connected) throw new Error("not connected");
    this.writes.push({ char, data: data.slice(), withResponse });
    this.onWrite?.(data);
  }

  subscribe(
    _d: string,
    _s: string,
    _c: string,
    onData: (d: Uint8Array) => void,
    onError: (e: Error) => void,
  ): () => void {
    this.notify = onData;
    this.notifyError = onError;
    return () => {
      this.notify = undefined;
    };
  }

  onDisconnected(_deviceId: string, cb: () => void): () => void {
    this.disconnectCb = cb;
    return () => {
      this.disconnectCb = undefined;
    };
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  // -- test helpers --
  push(data: Uint8Array): void {
    this.notify?.(data);
  }

  failNotify(e: Error): void {
    this.notifyError?.(e);
  }

  dropConnection(): void {
    this.connected = false;
    this.disconnectCb?.();
  }

  get subscribed(): boolean {
    return this.notify !== undefined;
  }
}

export const char = (
  service: string,
  uuid: string,
  flags: Partial<Omit<BleCharacteristicInfo, "serviceUuid" | "uuid">>,
): BleCharacteristicInfo => ({
  serviceUuid: service,
  uuid,
  writeWithResponse: false,
  writeWithoutResponse: false,
  notify: false,
  indicate: false,
  ...flags,
});
