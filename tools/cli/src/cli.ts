import { parseArgs } from "node:util";
import {
  ElmDriver,
  ElmError,
  TransportError,
  groupDtcsByEcu,
  readMode09,
  type EcuDtcs,
  type Mode09Result,
  type ObdResponse,
  type Transport,
} from "@obda/core";
import { TcpTransport } from "@obda/core-node";
import { DecodeError, decodePid, formatPid } from "./decode.js";

// User-facing text is Mongolian (CLAUDE.md: UI text mn first). Moves to i18n files with P1-11.
export const USAGE = `Хэрэглээ: obda <команд> [сонголтууд]

ELM327 адаптераас TCP-ээр зөвхөн унших оношлогоо (анхдагч: obdsim симулятор).

Командууд:
  vin              VIN унших (Mode 09 PID 02)
  dtc              Хадгалагдсан алдааны кодуудыг унших (Mode 03)
  pid <hex>        Mode 01 PID унших, жишээ нь "obda pid 0C"

Сонголтууд:
  --host <host>    Адаптерын хаяг (анхдагч 127.0.0.1)
  --port <port>    Адаптерын порт (анхдагч 35000)
  --timeout <ms>   Команд тус бүрийн хүлээх хугацаа (анхдагч 5000)
  --json           Машинаар уншигдах гаралт
  -h, --help       Энэ тусламжийг харуулах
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
    throw new UsageError(`--port буруу байна: ${values.port}`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1)
    throw new UsageError(`--timeout буруу байна: ${values.timeout}`);
  const base = { host: values.host, port, timeoutMs, json: values.json };

  if (values.help || command === undefined || command === "help") return { command: "help", ...base };
  if (rest.length > 0) throw new UsageError(`илүү аргумент: ${rest[0]}`);
  if (command === "vin" || command === "dtc") {
    if (arg !== undefined) throw new UsageError(`илүү аргумент: ${arg}`);
    return { command, ...base };
  }
  if (command === "pid") {
    if (arg === undefined || !/^[0-9A-Fa-f]{2}$/.test(arg))
      throw new UsageError("pid-д нэг hex байт өгнө, жишээ нь 0C");
    return { command, pid: arg.toUpperCase(), ...base };
  }
  throw new UsageError(`үл мэдэгдэх команд: ${command}`);
}

function formatVin(r: Mode09Result<"vin">): string {
  if ("negativeResponse" in r)
    return `ECU татгалзсан (NRC 0x${r.negativeResponse.toString(16).toUpperCase().padStart(2, "0")})`;
  if ("error" in r) return `хариу буруу форматтай (${r.error})`;
  if (!r.value.vin) return "(VIN байхгүй)";
  return r.value.valid17
    ? r.value.vin
    : `${r.value.vin} (17 тэмдэгтэй VIN биш — JDM арлын дугаар байж болно)`;
}

function formatDtcs(g: EcuDtcs): string {
  if (g.error) return `хариу буруу форматтай (${g.error})`;
  if (g.negativeResponse !== undefined) {
    return `ECU татгалзсан (NRC 0x${g.negativeResponse.toString(16).toUpperCase().padStart(2, "0")})`;
  }
  return g.dtcs.length ? g.dtcs.join(" ") : "(алдааны код байхгүй)";
}

async function execute(p: Parsed, driver: ElmDriver, io: CliIo): Promise<number> {
  const request = p.command === "vin" ? "0902" : p.command === "dtc" ? "03" : `01${p.pid}`;
  const responses: ObdResponse[] = await driver.request(request);
  if (responses.length === 0) {
    io.stderr(`obda: ${request} хүсэлтэд хариу ирсэнгүй (NO DATA)
`);
    return EXIT.NO_RESPONSE;
  }
  const can = driver.protocol?.can ?? true;
  let rows: { ecu: string }[];
  let lines: string[];
  if (p.command === "dtc") {
    const groups = groupDtcsByEcu(responses, "stored", { can });
    rows = groups;
    lines = groups.map((g) => `${g.ecu}  ${formatDtcs(g)}`);
  } else if (p.command === "vin") {
    const results = readMode09(responses, "vin", { can });
    rows = results;
    lines = results.map((r) => `${r.ecu}  ${formatVin(r)}`);
  } else {
    const pids = responses.map((r) => ({ ecu: r.ecu, ...decodePid(r.payload) }));
    rows = pids;
    lines = pids.map((d) => `${d.ecu}  ${formatPid(d)}`);
  }
  io.stdout(
    p.json
      ? `${JSON.stringify(rows)}
`
      : lines
          .map(
            (l) => `${l}
`,
          )
          .join(""),
  );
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
    // Read-only: the driver blocks state-changing services by default (no allowWriteServices).
    const driver = new ElmDriver(transport, { timeoutMs: parsed.timeoutMs });
    await driver.initialize({ probeVehicle: false });
    return await execute(parsed, driver, io);
  } catch (e) {
    if (e instanceof ElmError || e instanceof TransportError || e instanceof DecodeError) {
      io.stderr(`obda: адаптер/холболтын алдаа: ${e.message}\n`);
      return EXIT.ADAPTER;
    }
    throw e;
  } finally {
    await transport.close();
  }
}
