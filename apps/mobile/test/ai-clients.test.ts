import type { DiagnosisRequest } from "@obda/diag-ai";
import { describe, expect, it, vi } from "vitest";
import {
  DiagnosisAbortedError,
  RemoteDiagnosisError,
  createDiagnosisRunner,
  createRemoteClient,
  noSessionTokenProvider,
  parseApiBaseUrl,
  selectRemoteClient,
  type DiagnosisClient,
  type FetchLike,
  type HttpResponseLike,
  type SessionTokenProvider,
} from "../src/ai/clients";
import { offlineClient, validDiagnosis } from "./ai-fixtures";

const REQUEST: DiagnosisRequest = { dtcs: [{ code: "P0301", status: "stored" }], locale: "mn" };
const tokens = (token: string | null): SessionTokenProvider => ({
  getAccessToken: () => Promise.resolve(token),
});
const json = (status: number, body: unknown): HttpResponseLike => ({
  ok: status >= 200 && status < 300,
  status,
  json: () => Promise.resolve(body),
});

describe("parseApiBaseUrl", () => {
  it("accepts https and local development http", () => {
    expect(parseApiBaseUrl("https://api.example.mn/")).toBe("https://api.example.mn");
    expect(parseApiBaseUrl(" https://api.example.mn:8443/base ")).toBe("https://api.example.mn:8443/base");
    expect(parseApiBaseUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(parseApiBaseUrl("http://10.0.2.2:3000")).toBe("http://10.0.2.2:3000");
  });

  it("rejects unset, plain http to the internet, credentials, queries and other schemes", () => {
    for (const bad of [
      undefined,
      null,
      "",
      "   ",
      "http://api.example.mn",
      "https://user:pass@api.example.mn",
      "https://api.example.mn/?x=1",
      "https://api.example.mn/#f",
      "ftp://api.example.mn",
      "javascript:alert(1)",
      "api.example.mn",
    ]) {
      expect(parseApiBaseUrl(bad), String(bad)).toBeNull();
    }
  });
});

describe("selectRemoteClient", () => {
  const fetch: FetchLike = () => Promise.reject(new Error("unused"));

  it("is off without an API URL (default build)", () => {
    expect(selectRemoteClient({ apiUrl: undefined, tokens: noSessionTokenProvider, fetch })).toBeNull();
    expect(
      selectRemoteClient({ apiUrl: "http://example.com", tokens: noSessionTokenProvider, fetch }),
    ).toBeNull();
  });

  it("is a remote client with a valid API URL", () => {
    expect(
      selectRemoteClient({ apiUrl: "https://api.example.mn", tokens: noSessionTokenProvider, fetch })?.source,
    ).toBe("remote");
  });
});

describe("offline client", () => {
  it("answers from the on-device knowledge base", async () => {
    const d = await offlineClient().diagnose(REQUEST);
    expect(d.mode).toBe("kb_static");
    expect(d.sources.map((s) => s.id)).toEqual(["dtc:P0301"]);
    expect(d.causes.length).toBeGreaterThan(0);
    expect(d.disclaimer.length).toBeGreaterThan(0);
  });

  it("applies the safety rules: chassis codes need a professional and carry warnings", async () => {
    const d = await offlineClient().diagnose({ dtcs: [{ code: "C0035" }], locale: "mn" });
    expect(d.safety.professional_required).toBe(true);
    expect(d.safety.topics).toContain("brakes");
    expect(d.safety.drive_ok).toBe("no");
    expect(d.safety.warnings.length).toBeGreaterThan(0);
  });
});

describe("remote client", () => {
  const remote = (fetch: FetchLike, token: string | null = "tok_abc.123", timeoutMs?: number) =>
    createRemoteClient({
      baseUrl: "https://api.example.mn",
      tokens: tokens(token),
      fetch,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });

  it("posts the request with the bearer token and returns the checked diagnosis", async () => {
    const answer = { ...(await validDiagnosis()), mode: "ai" as const };
    delete answer.fallback_reason;
    const fetch = vi.fn<FetchLike>(() => Promise.resolve(json(200, answer)));
    const d = await remote(fetch).diagnose(REQUEST);
    expect(d).toEqual(answer);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.example.mn/v1/ai/diagnose");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer tok_abc.123");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual(REQUEST);
  });

  it("does not call the server without a usable session token", async () => {
    for (const token of [null, "", "bad token\r\nX-Evil: 1"]) {
      const fetch = vi.fn<FetchLike>();
      await expect(remote(fetch, token).diagnose(REQUEST)).rejects.toMatchObject({ code: "no_session" });
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("rejects server answers that do not match the schema", async () => {
    const good = await validDiagnosis();
    for (const bad of [
      null,
      "text",
      { ...good, version: 2 },
      { ...good, extra: true },
      { ...good, causes: [{ text: "x", probability: 2, rationale: "", source_ids: [], grounded: true }] },
      { ...good, sources: [{ id: "https://evil.example", code: "P0301", title: "x", review: "draft" }] },
      { ...good, safety: { ...good.safety, drive_ok: "maybe" } },
    ]) {
      const err = await remote(() => Promise.resolve(json(200, bad)))
        .diagnose(REQUEST)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteDiagnosisError);
      expect((err as RemoteDiagnosisError).code).toBe("invalid_response");
    }
  });

  it("maps HTTP and network failures to error codes", async () => {
    const cases: [FetchLike, string][] = [
      [() => Promise.resolve(json(401, {})), "unauthorized"],
      [() => Promise.resolve(json(429, {})), "rate_limited"],
      [() => Promise.resolve(json(400, {})), "bad_request"],
      [() => Promise.resolve(json(503, {})), "server"],
      [() => Promise.reject(new TypeError("Network request failed")), "network"],
      [
        () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("x")) }),
        "invalid_response",
      ],
    ];
    for (const [fetch, code] of cases) {
      await expect(remote(fetch).diagnose(REQUEST)).rejects.toMatchObject({ code });
    }
  });

  it("gives up after the time limit", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    await expect(remote(hanging, "tok", 10).diagnose(REQUEST)).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("runner: selection and fallback", () => {
  const failing = (err: unknown): DiagnosisClient => ({
    source: "remote",
    diagnose: () => Promise.reject(err),
  });

  it("uses the offline answer when no remote client is configured", async () => {
    const run = createDiagnosisRunner({ offline: offlineClient(), remote: null });
    const out = await run(REQUEST);
    expect(out).toMatchObject({ source: "offline", remoteError: null });
    expect(out.diagnosis.mode).toBe("kb_static");
  });

  it("prefers the remote answer when it works", async () => {
    const answer = await validDiagnosis();
    const remote: DiagnosisClient = { source: "remote", diagnose: () => Promise.resolve(answer) };
    const out = await createDiagnosisRunner({ offline: offlineClient(), remote })(REQUEST);
    expect(out).toEqual({ diagnosis: answer, source: "remote", remoteError: null });
  });

  it("falls back to the offline answer and says why", async () => {
    const run = createDiagnosisRunner({
      offline: offlineClient(),
      remote: failing(new RemoteDiagnosisError("network")),
    });
    const out = await run(REQUEST);
    expect(out).toMatchObject({ source: "offline", remoteError: "network" });
    expect(out.diagnosis.sources.map((s) => s.id)).toEqual(["dtc:P0301"]);
  });

  it("falls back silently when the user is not signed in", async () => {
    const run = createDiagnosisRunner({
      offline: offlineClient(),
      remote: failing(new RemoteDiagnosisError("no_session")),
    });
    expect(await run(REQUEST)).toMatchObject({ source: "offline", remoteError: null });
  });

  it("treats unexpected remote errors as a server failure", async () => {
    const run = createDiagnosisRunner({ offline: offlineClient(), remote: failing(new Error("boom")) });
    expect(await run(REQUEST)).toMatchObject({ source: "offline", remoteError: "server" });
  });

  it("stops when the caller cancels", async () => {
    const ac = new AbortController();
    const remote: DiagnosisClient = {
      source: "remote",
      diagnose: () => {
        ac.abort();
        return Promise.reject(new RemoteDiagnosisError("network"));
      },
    };
    const offline = offlineClient();
    const spy = vi.spyOn(offline, "diagnose");
    const run = createDiagnosisRunner({ offline, remote });
    await expect(run(REQUEST, ac.signal)).rejects.toBeInstanceOf(DiagnosisAbortedError);
    expect(spy).not.toHaveBeenCalled();
  });
});
