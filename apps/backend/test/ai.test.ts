import type { LlmClient, LlmCompletion } from "@obda/diag-ai";
import { loadKnowledgeBase } from "@obda/diag-ai/node";
import { describe, expect, it } from "vitest";
import { OutboxAlertNotifier } from "../src/adapters/alert-notifier.js";
import { createMemoryRepositories } from "../src/adapters/memory.js";
import { OutboxSmsSender } from "../src/adapters/sms.js";
import { createServices } from "../src/app.js";
import type { AuthContext } from "../src/auth/session-service.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { Api } from "../src/http/api.js";
import { ManualClock } from "../src/shared/clock.js";
import {
  PHONE_A,
  RecordingLogger,
  TEST_SECRET,
  type TestApp,
  errorCode,
  login,
  testConfig,
} from "./helpers.js";

const kb = loadKnowledgeBase();

/** The ApiError code a synchronous call throws. */
function thrownCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    const e = err as { code?: unknown; status?: unknown };
    return `${String(e.status)} ${String(e.code)}`;
  }
  return "no error";
}

async function aiApp(
  overrides: Record<string, string> = {},
  llm?: LlmClient,
): Promise<TestApp & { auth: AuthContext }> {
  const config = testConfig(overrides);
  const clock = new ManualClock();
  const sms = new OutboxSmsSender();
  const logger = new RecordingLogger();
  const repos = createMemoryRepositories(clock);
  const notifier = new OutboxAlertNotifier();
  const services = createServices(config, {
    clock,
    logger,
    sms,
    repositories: repos,
    alertNotifier: notifier,
    kb: await kb,
    ...(llm ? { llm } : {}),
  });
  const app = { services, api: new Api(services), config, clock, sms, repos, logger, notifier } as TestApp;
  const { tokens } = await login(app, PHONE_A);
  const auth = await app.api.authenticate(`Bearer ${tokens.accessToken}`);
  return { ...app, auth };
}

describe("AI configuration", () => {
  it("defaults to no provider (knowledge-base answers only)", () => {
    const c = testConfig();
    expect(c.ai).toEqual({
      provider: "none",
      anthropicApiKey: null,
      model: "claude-opus-5-5",
      effort: "medium",
      timeoutMs: 60_000,
      maxRequestsPerUserPerHour: 20,
      kbDataDir: null,
    });
  });

  it("needs a key for Anthropic and never prints it", () => {
    const env = { NODE_ENV: "test", SERVER_SECRET: TEST_SECRET, AI_PROVIDER: "anthropic" };
    expect(() => loadConfig(env)).toThrow(ConfigError);
    try {
      loadConfig({ ...env, AI_EFFORT: "turbo", ANTHROPIC_API_KEY: "sk-ant-secret-value" });
      expect.unreachable();
    } catch (err) {
      expect(String((err as ConfigError).problems)).toContain("AI_EFFORT");
      expect(String((err as ConfigError).problems)).not.toContain("sk-ant-secret-value");
    }
    const ok = loadConfig({ ...env, ANTHROPIC_API_KEY: " sk-ant-x ", AI_MODEL: "claude-sonnet-5-5" });
    expect(ok.ai).toMatchObject({
      provider: "anthropic",
      anthropicApiKey: "sk-ant-x",
      model: "claude-sonnet-5-5",
    });
    expect(() => loadConfig({ ...env, ANTHROPIC_API_KEY: "k", AI_MODEL: "Bad Model!" })).toThrow(ConfigError);
  });

  it("wires the Anthropic adapter when configured", async () => {
    const config = testConfig({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-test" });
    const services = createServices(config, { sms: new OutboxSmsSender(), kb: await kb });
    expect(services.ai.provider).toBe("anthropic:claude-opus-5-5");
    expect(services.ai.kbSize).toBeGreaterThanOrEqual(300);
  });
});

describe("POST /v1/ai/diagnose", () => {
  it("answers from the KB without a provider and logs no user data", async () => {
    const app = await aiApp();
    const d = await app.api.diagnose(app.auth, {
      dtcs: [{ code: "p0301" }],
      symptoms: "VIN JTDKB20U093123456 сул эргэлт дээр чичирнэ",
    });
    expect(d).toMatchObject({ mode: "kb_static", fallback_reason: "no_provider" });
    expect(d.sources.map((s) => s.id)).toContain("dtc:P0301");
    const line = app.logger.entries.find((e) => e.message === "ai diagnosis");
    expect(line?.fields).toMatchObject({
      provider: "none",
      mode: "kb_static",
      codes: 1,
      fallback: "no_provider",
    });
    expect(app.logger.text()).not.toMatch(/JTDKB20U093123456|чичирнэ|P0301/);
  });

  it("uses the configured model and keeps the safety rules", async () => {
    const answer: LlmCompletion = {
      kind: "ok",
      text: JSON.stringify({
        summary: "Fine to drive.",
        causes: [{ text: "Disable the airbag light", probability: 0.9, rationale: "", source_ids: [] }],
        checks: [],
        drive_ok: "yes",
        safety_notes: [],
      }),
    };
    const llm: LlmClient = { name: "fake", complete: () => Promise.resolve(answer) };
    const app = await aiApp({}, llm);
    const d = await app.api.diagnose(app.auth, { dtcs: [{ code: "P0AA6" }] });
    expect(d.mode).toBe("ai");
    expect(d.causes).toEqual([]);
    expect(d.safety).toMatchObject({ drive_ok: "no", professional_required: true, topics: ["high_voltage"] });
  });

  it("validates the body", async () => {
    const app = await aiApp();
    expect(await errorCode(app.api.diagnose(app.auth, {}))).toBe("400 invalid_request");
    expect(await errorCode(app.api.diagnose(app.auth, { dtcs: [{ code: "P0301" }], vin: "x" }))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(app.api.diagnose(app.auth, { dtcs: [{ code: "Z9" }] }))).toBe(
      "400 invalid_request",
    );
  });

  it("limits requests per user per hour", async () => {
    const app = await aiApp({ AI_MAX_REQUESTS_PER_USER_PER_HOUR: "2" });
    const body = { dtcs: [{ code: "P0420" }] };
    await app.api.diagnose(app.auth, body);
    await app.api.diagnose(app.auth, body);
    expect(await errorCode(app.api.diagnose(app.auth, body))).toBe("429 rate_limited");
    app.clock.advance(60 * 60 * 1000 + 1);
    await expect(app.api.diagnose(app.auth, body)).resolves.toMatchObject({ mode: "kb_static" });
  });
});

describe("GET /v1/kb/dtc/:code", () => {
  it("returns an entry, or what the code itself says when unknown", async () => {
    const app = await aiApp();
    expect(app.api.lookupDtc(app.auth, "p0420", {})).toMatchObject({
      known: true,
      code: "P0420",
      severity: 1,
    });
    expect(app.api.lookupDtc(app.auth, "P0420", { make: "Toyota" })).toMatchObject({ known: true });
    expect(app.api.lookupDtc(app.auth, "C0035", undefined)).toMatchObject({ known: false, code: "C0035" });
    expect(thrownCode(() => app.api.lookupDtc(app.auth, "hello", {}))).toBe("400 invalid_request");
    expect(thrownCode(() => app.api.lookupDtc(app.auth, "P0420", { other: "1" }))).toBe(
      "400 invalid_request",
    );
  });
});
