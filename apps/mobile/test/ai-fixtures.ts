import type { DecodedPid, FreezeFrame, PidSample } from "@obda/core";
import type { DtcEntryInput } from "@obda/dtc-kb";
import type { Diagnosis } from "@obda/diag-ai";
import { createOfflineClient } from "../src/ai/clients";

const entry = (
  code: string,
  system: DtcEntryInput["system"],
  drive_ok: "yes" | "caution" | "no",
  causes: string[],
): DtcEntryInput => ({
  code,
  system,
  title: { mn: `${code} гарчиг`, en: `${code} title` },
  description: { mn: "Тайлбар" },
  severity: 2,
  drive_ok,
  common_causes: causes.map((c, i) => ({ text: { mn: c, en: c }, likelihood: i === 0 ? "high" : "low" })),
  checks: [{ step: { mn: "Холбогчийг шалгах", en: "Check the connector" }, difficulty: "easy", tools: [] }],
  sources: [{ title: "SAE J2012" }],
  review: { status: "draft" },
});

export const KB = {
  version: "test-1",
  entries: [
    entry("P0301", "powertrain", "caution", ["Оч асаах лаа элэгдсэн", "Форсунк бөглөрсөн"]),
    entry("P0171", "powertrain", "yes", ["Агаар сорох"]),
    entry("C0035", "chassis", "no", ["Дугуйн хурдны мэдрэгч гэмтсэн"]),
  ],
};

export const offlineClient = () => createOfflineClient(KB);

export function decoded(
  pid: number,
  name: string,
  fields: { key: string; value: DecodedPid["fields"][number]["value"]; unit: string }[],
): DecodedPid {
  return { pid, key: `pid_${pid.toString(16)}`, name: { mn: `${name} мн`, en: name }, fields };
}

export const rpm = (value: number) => decoded(0x0c, "Engine RPM", [{ key: "rpm", value, unit: "rpm" }]);
export const coolant = (value: number) =>
  decoded(0x05, "Coolant temperature", [{ key: "temp", value, unit: "°C" }]);

export function sample(t: number, pid: DecodedPid, ecu = "7E8"): PidSample {
  return { t, ecu, pid };
}

export function frame(dtc: string | null, pids: DecodedPid[]): FreezeFrame {
  return { ecu: "7E8", frame: 0, dtc, pids: pids.map((p) => ({ ...p, frame: 0 })) };
}

/** A valid diagnosis from the on-device KB, for remote-response tests. */
export async function validDiagnosis(code = "P0301"): Promise<Diagnosis> {
  return offlineClient().diagnose({ dtcs: [{ code }], locale: "mn" });
}
