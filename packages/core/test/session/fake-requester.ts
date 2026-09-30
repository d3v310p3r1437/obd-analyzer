import { hexToBytes } from "../../src/bytes/index.js";
import type { ObdResponse, ObdRequester, ProtocolInfo } from "../../src/index.js";
import { ElmError, getProtocol } from "../../src/index.js";

/** Map of normalised request hex -> "ECU:payloadhex" entries, or an Error to throw. */
export type Script = Record<string, string[] | Error>;

export class FakeRequester implements ObdRequester {
  readonly requests: string[] = [];
  readonly protocol: ProtocolInfo | null;

  constructor(
    private readonly script: Script,
    protocolId = 6,
  ) {
    this.protocol = getProtocol(protocolId) ?? null;
  }

  async request(request: Uint8Array | string): Promise<ObdResponse[]> {
    const hex =
      typeof request === "string"
        ? request.replace(/\s+/g, "").toUpperCase()
        : Array.from(request, (b) => b.toString(16).padStart(2, "0"))
            .join("")
            .toUpperCase();
    this.requests.push(hex);
    const entry = this.script[hex];
    if (entry instanceof Error) throw entry;
    return (entry ?? []).map((e) => {
      const [ecu, payload] = e.split(":") as [string, string];
      return { ecu, payload: hexToBytes(payload) };
    });
  }
}

export const busError = () => new ElmError("BUS_BUSY", "BUS BUSY");
