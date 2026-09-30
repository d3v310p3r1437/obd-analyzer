import { parseArgs } from "node:util";
import { TransportError, type Transport } from "@obda/core";
import { TcpTransport } from "@obda/core-node";
import { DecodeError, decodeDtcs, decodePid, decodeVin, type PidValue } from "./decode.js";
import { ElmError, ElmSession, type EcuResponse } from "./elm-session.js";

export const USAGE = `Usage: obda <command> [options]

Read-only diagnostics against an ELM327 over TCP (default: the obdsim simulator).

Commands:
  vin              Read the VIN (Mode 09 PID 02)
  dtc              Read stored DTCs (Mode 03)
  pid <hex>        Read a Mode 01 PID, e.g. "obda pid 0C"

Options:
  --host <host>    Adapter host (default 127.0.0.1)
  --port <port>    Adapter port (default 35000)
  --timeout <ms>   Per-command timeout (default 5000)
  --json           Machine-readable output
  -h, --help       Show this help
`;

export const EXIT = { OK: 0, NO_RESPONSE: 1, ADAPTER: 2, USAGE: 64 } as const;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Injected in tests; defaults to a TCP transport. */
  createTransport?(host: string, port: number): Transport;
}

class UsageError extends Error {}

interface Parsed {
  command: "vin" | "dtc" | "pid" | "help";
  pid?: string;
  host: string;
  port: number;
  timeoutMs: number;
  json: boolean;
}

function parse(argv: string[]): Parsed {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        host: { type: "string", default: "127.0.0.1" },
        port: { type: "string", default: "35000" },
        timeout: { type: "string", default: "5000" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const [command, arg, ...rest] = positionals;
  const port = Number(values.port);
  const timeoutMs = Number(values.timeout);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new UsageError(`invalid --port ${values.port}`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1)
    throw new UsageError(`invalid --timeout ${values.timeout}`);
  const base = { host: values.host, port, timeoutMs, json: values.json };

  if (values.help || command === undefined || command === "help") return { command: "help", ...base };
  if (rest.length > 0) throw new UsageError(`unexpected argument ${rest[0]}`);
  if (command === "vin" || command === "dtc") {
    if (arg !== undefined) throw new UsageError(`unexpected argument ${arg}`);
    return { command, ...base };
  }
  if (command === "pid") {
    if (arg === undefined || !/^[0-9A-Fa-f]{2}$/.test(arg))
      throw new UsageError("pid needs one hex byte, e.g. 0C");
    return { command, pid: arg.toUpperCase(), ...base };
  }
  throw new UsageError(`unknown command ${command}`);
}

function formatPid(v: PidValue): string {
  if (Array.isArray(v.value)) {
    const list = v.value.map((n) => n.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    return `${v.name}: ${list || "(none)"}`;
  }
  return `${v.name}: ${v.value}${v.unit ? ` ${v.unit}` : ""}`;
}

async function execute(p: Parsed, session: ElmSession, io: CliIo): Promise<number> {
  const request = p.command === "vin" ? "0902" : p.command === "dtc" ? "03" : `01${p.pid}`;
  const responses: EcuResponse[] = await session.request(request);
  if (responses.length === 0) {
    io.stderr(`obda: no response to ${request} (NO DATA)\n`);
    return EXIT.NO_RESPONSE;
  }
  const rows = responses.map((r) => {
    if (p.command === "vin") return { ecu: r.ecu, vin: decodeVin(r.payload) };
    if (p.command === "dtc") return { ecu: r.ecu, dtcs: decodeDtcs(r.payload) };
    return { ecu: r.ecu, ...decodePid(r.payload) };
  });
  if (p.json) {
    io.stdout(`${JSON.stringify(rows)}\n`);
    return EXIT.OK;
  }
  for (const row of rows) {
    let text: string;
    if ("vin" in row) text = row.vin;
    else if ("dtcs" in row) text = row.dtcs.length ? row.dtcs.join(" ") : "(no DTCs)";
    else text = formatPid(row);
    io.stdout(`${row.ecu}  ${text}\n`);
  }
  return EXIT.OK;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let parsed: Parsed;
  try {
    parsed = parse(argv);
  } catch (e) {
    io.stderr(`obda: ${(e as Error).message}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (parsed.command === "help") {
    io.stdout(USAGE);
    return EXIT.OK;
  }

  const transport = io.createTransport
    ? io.createTransport(parsed.host, parsed.port)
    : new TcpTransport({ host: parsed.host, port: parsed.port });
  try {
    await transport.open({ timeoutMs: parsed.timeoutMs });
    const session = new ElmSession(transport, { timeoutMs: parsed.timeoutMs });
    await session.init();
    return await execute(parsed, session, io);
  } catch (e) {
    if (e instanceof ElmError || e instanceof TransportError || e instanceof DecodeError) {
      io.stderr(`obda: ${e.message}\n`);
      return EXIT.ADAPTER;
    }
    throw e;
  } finally {
    await transport.close();
  }
}
