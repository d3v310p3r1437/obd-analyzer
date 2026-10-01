import { utf8Decode, utf8Encode, type BleCharacteristicInfo, type BleLink } from "@obda/core";

const CHARS: BleCharacteristicInfo[] = [
  {
    serviceUuid: "fff0",
    uuid: "fff1",
    notify: true,
    indicate: false,
    writeWithResponse: false,
    writeWithoutResponse: false,
  },
  {
    serviceUuid: "fff0",
    uuid: "fff2",
    notify: false,
    indicate: false,
    writeWithResponse: false,
    writeWithoutResponse: true,
  },
];

/**
 * BLE link that behaves like an ELM327 adapter (echo off from the start for simplicity).
 * `responses` maps normalised commands to response bodies; unknown AT -> OK, unknown OBD -> NO DATA.
 */
export class FakeBleElm implements BleLink {
  readonly commands: string[] = [];
  connectFailures = 0;
  private onData: ((d: Uint8Array) => void) | undefined;
  private buffer = "";

  constructor(private readonly responses: Record<string, string> = {}) {}

  async connect(): Promise<void> {
    if (this.connectFailures > 0) {
      this.connectFailures--;
      throw new Error("connect failed");
    }
  }

  async discover(): Promise<BleCharacteristicInfo[]> {
    return CHARS;
  }

  async write(_d: string, _s: string, _c: string, data: Uint8Array): Promise<void> {
    this.buffer += utf8Decode(data);
    let idx: number;
    while ((idx = this.buffer.indexOf("\r")) >= 0) {
      const cmd = this.buffer.slice(0, idx).toUpperCase().replace(/\s+/g, "");
      this.buffer = this.buffer.slice(idx + 1);
      this.commands.push(cmd);
      const defaults: Record<string, string> = {
        ATZ: "\r\rELM327 v2.2",
        ATI: "ELM327 v2.2",
        ATDPN: "A6",
        STI: "?",
      };
      const body = this.responses[cmd] ?? defaults[cmd] ?? (cmd.startsWith("AT") ? "OK" : "NO DATA");
      const out = utf8Encode(`${body}\r\r>`);
      queueMicrotask(() => this.onData?.(out));
    }
  }

  subscribe(_d: string, _s: string, _c: string, onData: (d: Uint8Array) => void): () => void {
    this.onData = onData;
    return () => {
      this.onData = undefined;
    };
  }

  onDisconnected(): () => void {
    return () => undefined;
  }

  async disconnect(): Promise<void> {
    this.onData = undefined;
  }
}

const hex = (s: string) =>
  Array.from(utf8Encode(s), (b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");

/** ELM responses (headers on) for a CAN car with two ECUs and a VIN. */
export function canCarResponses(vin = "1D4GP00R55B123456"): Record<string, string> {
  const v = hex(vin).split(" ");
  return {
    "0100": "7E8 06 41 00 98 18 00 01\r7E9 06 41 00 80 00 00 00",
    "0902": [
      `7E8 10 14 49 02 01 ${v.slice(0, 3).join(" ")}`,
      `7E8 21 ${v.slice(3, 10).join(" ")}`,
      `7E8 22 ${v.slice(10, 17).join(" ")}`,
    ].join("\r"),
  };
}
