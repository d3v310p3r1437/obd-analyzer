import { MemoryTransport, utf8Decode, utf8Encode } from "../../src/index.js";

export interface FakeElmOptions {
  /** Response body per normalised command (upper case, no spaces). */
  responses?: Record<string, string | string[]>;
  /** Banner returned by ATZ / ATI. */
  version?: string;
  /** Answer to STI (STN chips); undefined -> "?". */
  sti?: string;
  /** Answer to ATDPN. */
  dpn?: string;
  /** Commands that never get a prompt back (simulate a hung adapter). */
  hang?: string[];
}

/**
 * Scripted ELM327: echo starts ON (like a real chip) and follows ATE0/ATE1; answers are
 * terminated by "\r\r>". `responses[cmd]` may be an array to return different answers in turn.
 */
export function fakeElm(options: FakeElmOptions = {}): MemoryTransport & { commands: string[] } {
  const version = options.version ?? "ELM327 v1.5";
  let echo = true;
  const counters = new Map<string, number>();
  const commands: string[] = [];
  const t = new MemoryTransport((written) => {
    const raw = utf8Decode(written).replace(/\r$/, "");
    const cmd = raw.toUpperCase().replace(/\s+/g, "");
    commands.push(cmd);
    if (options.hang?.includes(cmd)) return undefined;
    let body: string;
    const scripted = options.responses?.[cmd];
    if (scripted !== undefined) {
      const list = Array.isArray(scripted) ? scripted : [scripted];
      const i = counters.get(cmd) ?? 0;
      counters.set(cmd, i + 1);
      body = list[Math.min(i, list.length - 1)] as string;
    } else if (cmd === "ATZ" || cmd === "ATWS") {
      body = `\r\r${version}`;
      echo = true;
    } else if (cmd === "ATI") {
      body = version;
    } else if (cmd === "STI") {
      body = options.sti ?? "?";
    } else if (cmd === "ATDPN") {
      body = options.dpn ?? "A6";
    } else if (cmd === "ATRV") {
      body = "12.6V";
    } else if (cmd === "AT@1") {
      body = "OBDII to RS232 Interpreter";
    } else if (cmd.startsWith("AT")) {
      body = "OK";
    } else {
      body = "NO DATA";
    }
    const out = `${echo && cmd !== "" ? `${raw}\r` : ""}${body}\r\r>`;
    if (cmd === "ATE0") echo = false;
    if (cmd === "ATE1") echo = true;
    return utf8Encode(out);
  });
  return Object.assign(t, { commands });
}
