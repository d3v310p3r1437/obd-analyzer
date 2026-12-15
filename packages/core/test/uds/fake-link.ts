import { bytesToHex, hexToBytes } from "../../src/bytes/index.js";
import type { UdsLink, UdsLinkOptions } from "../../src/index.js";

/** Scripted UDS link: request hex -> list of answers (each a list of message hex strings). */
export class FakeUdsLink implements UdsLink {
  readonly sent: string[] = [];
  readonly timeouts: number[] = [];
  readonly receiveTimeouts: number[] = [];
  private readonly counters = new Map<string, number>();

  constructor(
    private readonly script: Record<string, string[][]>,
    /** Batches handed out by receive(), in order; undefined = the link cannot receive. */
    private readonly later?: string[][],
  ) {
    if (later) {
      this.receive = async (opts: UdsLinkOptions) => {
        this.receiveTimeouts.push(opts.timeoutMs);
        return (this.later?.shift() ?? []).map((m) => hexToBytes(m.replace(/\s+/g, "")));
      };
    }
  }

  receive?: (opts: UdsLinkOptions) => Promise<Uint8Array[]>;

  async exchange(request: Uint8Array, opts: UdsLinkOptions): Promise<Uint8Array[]> {
    const k = bytesToHex(request, { upper: true });
    this.sent.push(k);
    this.timeouts.push(opts.timeoutMs);
    const answers = this.script[k] ?? [[]];
    const i = this.counters.get(k) ?? 0;
    this.counters.set(k, i + 1);
    const answer = answers[Math.min(i, answers.length - 1)] ?? [];
    return answer.map((m) => hexToBytes(m.replace(/\s+/g, "")));
  }
}
