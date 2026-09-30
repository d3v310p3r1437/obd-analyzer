import { MemoryTransport, utf8Decode, utf8Encode } from "@obda/core";

/**
 * Minimal scripted ELM327 for tests: echo off, returns `responses[cmd]` followed by the prompt.
 * Unknown AT commands answer OK; unknown OBD requests answer NO DATA.
 */
export function fakeElm(responses: Record<string, string>): MemoryTransport {
  return new MemoryTransport((written) => {
    const cmd = utf8Decode(written).trim().toUpperCase().replace(/\s+/g, "");
    let body = responses[cmd];
    if (body === undefined)
      body = cmd.startsWith("AT") ? (cmd === "ATZ" ? "\r\rELM327 v1.5" : "OK") : "NO DATA";
    return utf8Encode(`${body}\r\r>`);
  });
}
