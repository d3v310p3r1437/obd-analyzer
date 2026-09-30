import { parseArgs } from "node:util";
import {
  ElmDriver,
  ElmError,
  TransportError,
  groupDtcsByEcu,
  type EcuDtcs,
  type ObdResponse,
  type Transport,
} from "@obda/core";
import { TcpTransport } from "@obda/core-node";
import { DecodeError, decodePid, decodeVin, formatPid } from "./decode.js";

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
    io.stderr(`obda: ${request} хүсэлтэд хариу ирсэнгүй (NO DATA)\n`);
    return EXIT.NO_RESPONSE;
  }
  if (p.command === "dtc") {
    const groups = groupDtcsByEcu(responses, "stored", { can: driver.protocol?.can ?? true });
    io.stdout(
      p.json
        ? `${JSON.stringify(groups)}
`
        : groups
            .map(
              (g) => `${g.ecu}  ${formatDtcs(g)}
`,
            )
            .join(""),
    );
    return EXIT.OK;
  }
  const rows = responses.map((r) =>
    p.command === "vin" ? { ecu: r.ecu, vin: decodeVin(r.payload) } : { ecu: r.ecu, ...decodePid(r.payload) },
  );
  if (p.json) {
    io.stdout(`${JSON.stringify(rows)}\n`);
    return EXIT.OK;
  }
  for (const row of rows) {
    let text: string;
    if ("vin" in row) text = row.vin;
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
