// HTML for expo-print (rendered to PDF). Pure function: all text is escaped.

import { localized } from "../dtc/dtc-store";
import type { ReportModel } from "./report-model";

export type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface RenderOptions {
  t: Translate;
  lang: string;
  /** Default false: only the last 6 characters of the VIN are shown (CLAUDE.md rule 6, SECURITY §6). */
  includeFullVin: boolean;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);
}

const SEVERITY_COLORS = ["#2563EB", "#15803D", "#B45309", "#B91C1C"];

const STYLE = `
  body { font-family: -apple-system, Roboto, "Noto Sans", sans-serif; color: #111827; font-size: 12px; margin: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 15px; margin: 18px 0 6px; border-bottom: 1px solid #D5DAE1; }
  h3 { font-size: 13px; margin: 10px 0 2px; } .muted { color: #4B5563; } .card { border: 1px solid #D5DAE1; border-radius: 8px; padding: 8px 10px; margin: 6px 0; }
  .sev { border-left: 6px solid; } .warn { background: #FEF2F2; border-color: #B91C1C; } table { border-collapse: collapse; }
  td { padding: 2px 10px 2px 0; vertical-align: top; } ul { margin: 2px 0 2px 18px; padding: 0; }
`;

export function renderReportHtml(model: ReportModel, { t, lang, includeFullVin }: RenderOptions): string {
  const e = escapeHtml;
  const parts: string[] = [];
  const row = (k: string, v: string | null) =>
    v ? `<tr><td class="muted">${e(k)}</td><td>${e(v)}</td></tr>` : "";

  parts.push(`<h1>${e(t("report.title"))}</h1>`);
  parts.push(
    `<div class="muted">${e(t("report.generatedAt", { date: new Date(model.generatedAt).toISOString().slice(0, 16).replace("T", " ") + " UTC" }))}</div>`,
  );
  parts.push(
    `<table>${row(t("report.vehicle"), model.vehicleName)}${row(
      t("diagnostics.vin"),
      model.vin ? (includeFullVin ? model.vin.full : model.vin.masked) : null,
    )}${row(t("diagnostics.adapter"), model.adapter)}${row(t("diagnostics.protocol"), model.protocol)}</table>`,
  );

  // Summary
  const s = model.summary;
  parts.push(`<h2>${e(t("report.summary"))}</h2><table>`);
  parts.push(row(t("report.totalCodes"), String(s.totalCodes)));
  if (s.worstSeverity !== null) parts.push(row(t("report.worstSeverity"), t(`severity.${s.worstSeverity}`)));
  if (s.mil !== null) parts.push(row("MIL", t(s.mil ? "report.milOn" : "report.milOff")));
  parts.push(`</table>`);

  // Codes
  parts.push(`<h2>${e(t("report.codes"))}</h2>`);
  if (model.sections.length === 0) parts.push(`<p>${e(t("dtc.none"))}</p>`);
  for (const section of model.sections) {
    parts.push(`<h3>${e(t(`dtc.kinds.${section.kind}`))} (${section.count})</h3>`);
    for (const group of section.ecus) {
      parts.push(`<div class="muted">${e(group.ecu)} — ${e(t(`ecuRole.${group.role ?? "other"}`))}</div>`);
      for (const item of group.items) {
        const d = model.details[item.code];
        const color = item.severity === null ? "#D5DAE1" : (SEVERITY_COLORS[item.severity] ?? "#D5DAE1");
        parts.push(`<div class="card sev" style="border-left-color:${color}">`);
        if (!d || !d.known) {
          parts.push(`<b>${e(item.code)}</b> — ${e(t("dtc.unknown"))}`);
          if (d && d.scope === "manufacturer")
            parts.push(`<div class="muted">${e(t("dtc.manufacturerCode"))}</div>`);
          parts.push(`</div>`);
          continue;
        }
        parts.push(`<b>${e(item.code)}</b> — ${e(localized(d.title, lang))}`);
        parts.push(
          `<div class="muted">${e(t(`severity.${d.severity}`))} · ${e(t(`dtc.driveOk.${d.drive_ok}`))}</div>`,
        );
        if (d.professional_required) parts.push(`<div class="card warn">${e(t("dtc.professional"))}</div>`);
        parts.push(`<p>${e(localized(d.description, lang))}</p>`);
        parts.push(
          `<b>${e(t("dtc.causes"))}</b><ul>${d.common_causes.map((c) => `<li>${e(localized(c.text, lang))} <span class="muted">(${e(t(`dtc.likelihood.${c.likelihood}`))})</span></li>`).join("")}</ul>`,
        );
        parts.push(
          `<b>${e(t("dtc.checks"))}</b><ul>${d.checks
            .slice(0, 3)
            .map(
              (c) =>
                `<li>${e(localized(c.step, lang))}${c.tools.length ? ` <span class="muted">(${e(c.tools.join(", "))})</span>` : ""}</li>`,
            )
            .join("")}</ul>`,
        );
        if (d.review.status === "draft") parts.push(`<div class="muted">${e(t("dtc.draft"))}</div>`);
        parts.push(`</div>`);
      }
    }
  }

  // Freeze frames
  for (const f of model.freezeFrames) {
    parts.push(`<h2>${e(t("dtc.freezeFrame"))}${f.dtc ? ` — ${e(f.dtc)}` : ""}</h2><table>`);
    for (const p of f.pids) {
      const value = p.fields
        .map((fl) =>
          typeof fl.value === "number" ? `${Math.round(fl.value * 100) / 100} ${fl.unit}` : String(fl.value),
        )
        .join(", ");
      parts.push(row(localized(p.name, lang), value));
    }
    parts.push(`</table>`);
  }

  // Readiness + recently cleared
  if (model.readiness) {
    const r = model.readiness;
    parts.push(`<h2>${e(t("report.readiness"))}</h2>`);
    parts.push(
      `<p>${e(t("report.readinessSummary", { complete: r.complete, supported: r.supported }))}</p><table>`,
    );
    for (const m of r.monitors.filter((x) => x.supported)) {
      parts.push(row(localized(m.name, lang), t(m.complete ? "report.complete" : "report.incomplete")));
    }
    parts.push(`</table>`);
  }
  parts.push(`<h2>${e(t("report.recentClear.title"))}</h2>`);
  parts.push(`<p><b>${e(t(`report.recentClear.${model.recentClear.verdict}`))}</b></p>`);
  parts.push(`<p class="muted">${e(t("report.recentClear.note"))}</p>`);

  parts.push(`<h2>${e(t("report.notes"))}</h2><p class="muted">${e(t("report.disclaimer"))}</p>`);

  return `<!DOCTYPE html><html lang="${e(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${STYLE}</style></head><body>${parts.join("\n")}</body></html>`;
}
