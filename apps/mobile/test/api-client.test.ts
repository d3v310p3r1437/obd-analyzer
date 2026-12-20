import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAuthApi, createSyncApi, createTelematicsApi } from "../src/api/endpoints";
import {
  ApiError,
  buildQuery,
  createApiClient,
  pathSegment,
  statusToCode,
  type AccessTokenSource,
  type HttpFetch,
  type HttpResponse,
} from "../src/api/http";
import { AT, DEVICE, RT, TELEMETRY, json } from "./telematics-fixtures";

const BASE = "https://api.example.mn";
const okSchema = z.object({ ok: z.boolean() });

function recorder(...responses: (HttpResponse | Error)[]) {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const fetch: HttpFetch = (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const next = responses.shift();
    if (next === undefined) return Promise.reject(new Error("no more responses"));
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  return { fetch, calls };
}

const tokens = (token: string | null, extra: Partial<AccessTokenSource> = {}): AccessTokenSource => ({
  getAccessToken: () => Promise.resolve(token),
  ...extra,
});

async function failure(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }
  throw new Error("expected the call to fail");
}

describe("createApiClient", () => {
  it("is not configured without a valid base URL and never calls fetch", async () => {
    for (const apiUrl of [undefined, "", "http://api.example.mn", "ftp://x"]) {
      const fetch = vi.fn<HttpFetch>();
      const client = createApiClient({ apiUrl, fetch });
      expect(client.baseUrl).toBeNull();
      const err = await failure(client.request({ method: "GET", path: "/v1/devices", schema: okSchema }));
      expect(err.code).toBe("not_configured");
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("sends JSON with the bearer token and validates the answer", async () => {
    const { fetch, calls } = recorder(json(200, { ok: true, extra: "dropped" }));
    const client = createApiClient({ apiUrl: `${BASE}/`, fetch, tokens: tokens(AT) });
    const result = await client.request({
      method: "POST",
      path: "/v1/devices/claim",
      query: { limit: 5, skip: undefined },
      body: { a: 1 },
      auth: true,
      schema: okSchema,
    });
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        url: `${BASE}/v1/devices/claim?limit=5`,
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${AT}`,
          "Content-Type": "application/json",
        },
        body: '{"a":1}',
      },
    ]);
  });

  it("does not send a token to public endpoints", async () => {
    const { fetch, calls } = recorder(json(200, { ok: true }));
    const client = createApiClient({ apiUrl: BASE, fetch, tokens: tokens(AT) });
    await client.request({ method: "GET", path: "/v1/x", schema: okSchema });
    expect(calls[0]!.headers.Authorization).toBeUndefined();
  });

  it("refuses authenticated calls without a session (nothing is sent)", async () => {
    const fetch = vi.fn<HttpFetch>();
    const client = createApiClient({ apiUrl: BASE, fetch, tokens: tokens(null) });
    expect(
      (await failure(client.request({ method: "GET", path: "/v1/devices", auth: true, schema: okSchema })))
        .code,
    ).toBe("no_session");
    const noProvider = createApiClient({ apiUrl: BASE, fetch });
    expect(
      (
        await failure(
          noProvider.request({ method: "GET", path: "/v1/devices", auth: true, schema: okSchema }),
        )
      ).code,
    ).toBe("no_session");
    // A malformed token (header injection) is never put into a header.
    const bad = createApiClient({ apiUrl: BASE, fetch, tokens: tokens("at_x\r\nX-Evil: 1") });
    expect(
      (await failure(bad.request({ method: "GET", path: "/v1/devices", auth: true, schema: okSchema }))).code,
    ).toBe("no_session");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("maps error statuses and keeps the server's code and Retry-After", async () => {
    const { fetch } = recorder(
      json(409, { error: { code: "already_claimed" } }),
      json(429, { error: { code: "rate_limited" } }, { "retry-after": "42" }),
      json(500, "<html>"),
      json(400, { error: { code: "Bad Code With Spaces" } }),
    );
    const client = createApiClient({ apiUrl: BASE, fetch });
    const call = () => client.request({ method: "GET", path: "/v1/x", schema: okSchema });
    expect(await failure(call())).toMatchObject({
      code: "conflict",
      serverCode: "already_claimed",
      status: 409,
    });
    expect(await failure(call())).toMatchObject({ code: "rate_limited", retryAfterSeconds: 42 });
    const server = await failure(call());
    expect(server.code).toBe("server");
    expect(server.serverCode).toBeUndefined();
    expect((await failure(call())).serverCode).toBeUndefined();
  });

  it("rejects answers that do not match the schema", async () => {
    const { fetch } = recorder(json(200, { ok: "yes" }), {
      ok: true,
      status: 200,
      json: () => Promise.reject(new Error("bad json")),
    });
    const client = createApiClient({ apiUrl: BASE, fetch });
    const call = () => client.request({ method: "GET", path: "/v1/x", schema: okSchema });
    expect((await failure(call())).code).toBe("invalid_response");
    expect((await failure(call())).code).toBe("invalid_response");
  });

  it("separates network errors, timeouts and the caller's cancel", async () => {
    const network = createApiClient({
      apiUrl: BASE,
      fetch: () => Promise.reject(new TypeError("Network request failed")),
    });
    expect((await failure(network.request({ method: "GET", path: "/v1/x", schema: okSchema }))).code).toBe(
      "network",
    );

    const hanging: HttpFetch = (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    const slow = createApiClient({ apiUrl: BASE, fetch: hanging, timeoutMs: 5 });
    expect((await failure(slow.request({ method: "GET", path: "/v1/x", schema: okSchema }))).code).toBe(
      "timeout",
    );

    const ac = new AbortController();
    const client = createApiClient({ apiUrl: BASE, fetch: hanging, timeoutMs: 10_000 });
    const pending = client.request({ method: "GET", path: "/v1/x", schema: okSchema, signal: ac.signal });
    await Promise.resolve();
    ac.abort();
    expect((await failure(pending)).code).toBe("aborted");
    // Already cancelled: nothing is sent.
    const fetch = vi.fn<HttpFetch>();
    const idle = createApiClient({ apiUrl: BASE, fetch });
    expect(
      (await failure(idle.request({ method: "GET", path: "/v1/x", schema: okSchema, signal: ac.signal })))
        .code,
    ).toBe("aborted");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refreshes once when the server refuses the access token", async () => {
    const { fetch, calls } = recorder(
      json(401, { error: { code: "invalid_token" } }),
      json(200, { ok: true }),
    );
    let current = AT;
    const fresh = `at_${"B".repeat(43)}`;
    const invalidate = vi.fn((token: string) => {
      if (token === current) current = fresh;
    });
    const client = createApiClient({
      apiUrl: BASE,
      fetch,
      tokens: { getAccessToken: () => Promise.resolve(current), invalidateAccessToken: invalidate },
    });
    await expect(
      client.request({ method: "GET", path: "/v1/devices", auth: true, schema: okSchema }),
    ).resolves.toEqual({
      ok: true,
    });
    expect(invalidate).toHaveBeenCalledWith(AT);
    expect(calls.map((c) => c.headers.Authorization)).toEqual([`Bearer ${AT}`, `Bearer ${fresh}`]);
  });

  it("gives up after one retry and does not retry public calls", async () => {
    const { fetch, calls } = recorder(json(401, {}), json(401, {}));
    const client = createApiClient({
      apiUrl: BASE,
      fetch,
      tokens: { getAccessToken: () => Promise.resolve(AT), invalidateAccessToken: () => undefined },
    });
    // Same token after invalidation: no second request.
    expect(
      (await failure(client.request({ method: "GET", path: "/v1/d", auth: true, schema: okSchema }))).code,
    ).toBe("unauthorized");
    expect(calls).toHaveLength(1);
    expect(
      (await failure(client.request({ method: "POST", path: "/v1/auth/otp/verify", schema: okSchema }))).code,
    ).toBe("unauthorized");
    expect(calls).toHaveLength(2);
  });

  it("error messages carry no token, phone number or URL", async () => {
    const { fetch } = recorder(json(401, { error: { code: "invalid_code" }, phone: "+97699112233" }));
    const client = createApiClient({ apiUrl: BASE, fetch });
    const err = await failure(
      client.request({
        method: "POST",
        path: "/v1/auth/otp/verify",
        body: { phone: "+97699112233" },
        schema: okSchema,
      }),
    );
    expect(err.message).toBe("api request failed: unauthorized (401)");
    expect(String(err)).not.toMatch(/9911|api\.example|at_/);
  });

  it("only accepts paths under /v1/", async () => {
    const fetch = vi.fn<HttpFetch>();
    const client = createApiClient({ apiUrl: BASE, fetch });
    expect(
      (await failure(client.request({ method: "GET", path: "//evil.example/v1", schema: okSchema }))).code,
    ).toBe("bad_request");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("helpers", () => {
  it("encodes path segments and queries", () => {
    expect(pathSegment("OBDA_1-x")).toBe("OBDA_1-x");
    expect(pathSegment("a/../b?c")).toBe("a%2F..%2Fb%3Fc");
    expect(() => pathSegment("..")).toThrow(ApiError);
    expect(() => pathSegment("")).toThrow(ApiError);
    expect(buildQuery(undefined)).toBe("");
    expect(buildQuery({ a: undefined })).toBe("");
    expect(buildQuery({ limit: 50, q: "a b&c" })).toBe("?limit=50&q=a%20b%26c");
  });

  it("maps statuses", () => {
    expect([400, 401, 403, 404, 409, 413, 422, 429, 500, 502, 503].map(statusToCode)).toEqual([
      "bad_request",
      "unauthorized",
      "forbidden",
      "not_found",
      "conflict",
      "bad_request",
      "bad_request",
      "rate_limited",
      "server",
      "server",
      "unavailable",
    ]);
  });
});

describe("endpoints", () => {
  it("auth endpoints use the backend paths and bodies", async () => {
    const pair = {
      sessionId: "s1",
      accessToken: AT,
      accessTokenExpiresAt: 2000,
      refreshToken: RT,
      refreshTokenExpiresAt: 9000,
    };
    const { fetch, calls } = recorder(
      json(202, { retryAfterSeconds: 60, expiresInSeconds: 300 }),
      json(200, { ...pair, userId: "u1", isNewUser: true }),
      json(200, pair),
      { ok: true, status: 204, json: () => Promise.reject(new Error("no body")) },
    );
    const api = createAuthApi(createApiClient({ apiUrl: BASE, fetch }));
    await expect(api.requestOtp("+97699112233")).resolves.toEqual({
      retryAfterSeconds: 60,
      expiresInSeconds: 300,
    });
    await expect(
      api.verifyOtp({ phoneE164: "+97699112233", code: "123456", deviceName: "Android" }),
    ).resolves.toMatchObject({
      userId: "u1",
      accessToken: AT,
    });
    await expect(api.refresh(RT)).resolves.toMatchObject({ refreshToken: RT });
    await expect(api.logout(AT)).resolves.toBeUndefined();
    expect(
      calls.map((c) => [c.method, c.url.slice(BASE.length), c.body ?? null, c.headers.Authorization ?? null]),
    ).toEqual([
      ["POST", "/v1/auth/otp/request", '{"phone":"+97699112233"}', null],
      [
        "POST",
        "/v1/auth/otp/verify",
        '{"phone":"+97699112233","code":"123456","deviceName":"Android"}',
        null,
      ],
      ["POST", "/v1/auth/refresh", `{"refreshToken":"${RT}"}`, null],
      ["POST", "/v1/auth/logout", null, `Bearer ${AT}`],
    ]);
  });

  it("rejects malformed tokens from the server", async () => {
    const { fetch } = recorder(
      json(200, {
        sessionId: "s",
        accessToken: "nope",
        accessTokenExpiresAt: 1,
        refreshToken: RT,
        refreshTokenExpiresAt: 2,
      }),
    );
    const api = createAuthApi(createApiClient({ apiUrl: BASE, fetch }));
    expect((await failure(api.refresh(RT))).code).toBe("invalid_response");
  });

  it("telematics endpoints use the device routes", async () => {
    const { fetch, calls } = recorder(
      json(200, [DEVICE]),
      json(200, DEVICE),
      json(200, { point: TELEMETRY }),
      json(200, { point: null }),
      json(200, []),
      json(200, { ...DEVICE, locationConsent: false }),
      { ok: true, status: 204, json: () => Promise.reject(new Error("no body")) },
    );
    const api = createTelematicsApi(createApiClient({ apiUrl: BASE, fetch, tokens: tokens(AT) }));
    await expect(api.listDevices()).resolves.toEqual([DEVICE]);
    await expect(
      api.claimDevice({
        deviceId: DEVICE.id,
        claimCode: "ABCD1234WXYZ",
        vehicleId: "v1",
        locationConsent: true,
      }),
    ).resolves.toEqual(DEVICE);
    await expect(api.latestTelemetry(DEVICE.id)).resolves.toEqual(TELEMETRY);
    await expect(api.latestTelemetry(DEVICE.id)).resolves.toBeNull();
    await expect(api.listAlerts(DEVICE.id, 50)).resolves.toEqual([]);
    await expect(api.updateDevice(DEVICE.id, { locationConsent: false })).resolves.toMatchObject({
      locationConsent: false,
    });
    await expect(api.unbindDevice(DEVICE.id)).resolves.toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.url.slice(BASE.length)}`)).toEqual([
      "GET /v1/devices",
      "POST /v1/devices/claim",
      `GET /v1/devices/${DEVICE.id}/telemetry/latest`,
      `GET /v1/devices/${DEVICE.id}/telemetry/latest`,
      `GET /v1/devices/${DEVICE.id}/alerts?limit=50`,
      `PATCH /v1/devices/${DEVICE.id}`,
      `DELETE /v1/devices/${DEVICE.id}`,
    ]);
    expect(calls.every((c) => c.headers.Authorization === `Bearer ${AT}`)).toBe(true);
  });

  it("telemetry range pages pass from/to/limit and the cursor", async () => {
    const { fetch, calls } = recorder(
      json(200, { points: [TELEMETRY], nextCursor: "1799999700000.7" }),
      json(200, { points: [], nextCursor: null }),
      json(200, { points: [], nextCursor: "not a cursor" }),
    );
    const api = createTelematicsApi(createApiClient({ apiUrl: BASE, fetch, tokens: tokens(AT) }));
    await expect(api.telemetryRange(DEVICE.id, { from: 1, to: 2, limit: 500 })).resolves.toEqual({
      points: [TELEMETRY],
      nextCursor: "1799999700000.7",
    });
    await api.telemetryRange(DEVICE.id, { from: 1, to: 2, limit: 500, cursor: "1799999700000.7" });
    expect((await failure(api.telemetryRange(DEVICE.id, { from: 1, to: 2, limit: 500 }))).code).toBe(
      "invalid_response",
    );
    expect(calls[0]?.url).toBe(`${BASE}/v1/devices/${DEVICE.id}/telemetry?from=1&to=2&limit=500`);
    expect(calls[1]?.url).toBe(
      `${BASE}/v1/devices/${DEVICE.id}/telemetry?from=1&to=2&limit=500&cursor=1799999700000.7`,
    );
  });

  it("sync endpoints pull with a cursor and push changes", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const record = {
      kind: "vehicle",
      id,
      version: 3,
      createdAt: 1,
      updatedAt: 2,
      deleted: false,
      data: { name: "Приус", vinMasked: null },
    };
    const { fetch, calls } = recorder(
      json(200, { changes: [record], cursor: "17", hasMore: false }),
      json(200, { results: [{ kind: "vehicle", id, status: "applied", version: 4 }] }),
    );
    const api = createSyncApi(createApiClient({ apiUrl: BASE, fetch, tokens: tokens(AT) }));
    await expect(api.pull("0", 200)).resolves.toEqual({ changes: [record], cursor: "17", hasMore: false });
    await expect(
      api.push([{ kind: "vehicle", id, baseVersion: 3, deleted: false, data: { name: "A" } }]),
    ).resolves.toEqual([{ kind: "vehicle", id, status: "applied", version: 4 }]);
    expect(calls.map((c) => `${c.method} ${c.url.slice(BASE.length)}`)).toEqual([
      "GET /v1/sync/pull?cursor=0&limit=200",
      "POST /v1/sync/push",
    ]);
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({
      changes: [{ kind: "vehicle", id, baseVersion: 3, deleted: false, data: { name: "A" } }],
    });
  });
});
