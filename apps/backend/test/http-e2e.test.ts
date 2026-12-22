import "reflect-metadata";
import type { AddressInfo } from "node:net";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpApp } from "../src/nest/http-app.js";
import { PHONE_A, PHONE_B, type TestApp, createTestApp } from "./helpers.js";

/**
 * End to end over real HTTP, with no phone, device or database: the Nest application that main.ts serves
 * (routes, the deny-by-default guard, body parser, security headers, error mapping) in front of the
 * in-memory services. Each step goes through `fetch`, as the app does.
 */

let app: TestApp;
let http: NestExpressApplication;
let base: string;

beforeAll(async () => {
  app = createTestApp();
  http = await createHttpApp(app.services);
  await http.listen(0, "127.0.0.1");
  const address = http.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await http?.close();
});

interface Answer {
  status: number;
  headers: Headers;
  body: unknown;
}

async function call(
  method: string,
  path: string,
  options: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.raw !== undefined) body = options.raw;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined) headers["content-type"] ??= "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
}

const code = (a: Answer) => (a.body as { error?: { code?: string } } | null)?.error?.code;

interface Login {
  userId: string;
  accessToken: string;
  refreshToken: string;
}

async function signIn(phone: string): Promise<Login> {
  const sent = await call("POST", "/v1/auth/otp/request", { body: { phone } });
  expect(sent.status).toBe(202);
  const otp = app.sms.lastCodeFor(phone);
  expect(otp).toMatch(/^\d{6}$/);
  const verified = await call("POST", "/v1/auth/otp/verify", {
    body: { phone, code: otp, deviceName: "e2e" },
  });
  expect(verified.status).toBe(200);
  return verified.body as Login;
}

const uuid = () => crypto.randomUUID();

describe("HTTP end to end (no phone, device or database)", () => {
  it("refuses private routes without a token, with JSON errors and safe headers", async () => {
    const res = await call("GET", "/v1/me");
    expect(res.status).toBe(401);
    expect(code(res)).toBe("unauthorized");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-powered-by")).toBeNull();

    const forged = await call("GET", "/v1/me", { token: "at_not-a-real-token" });
    expect(forged.status).toBe(401);
  });

  it("answers bad bodies with generic codes, never an HTML page or the parser's message", async () => {
    const malformed = await call("POST", "/v1/auth/otp/request", { raw: "{ phone: " });
    expect(malformed.status).toBe(400);
    expect(JSON.stringify(malformed.body)).not.toContain("Unexpected");

    const tooLarge = await call("POST", "/v1/auth/otp/request", {
      raw: JSON.stringify({ phone: "x".repeat(600 * 1024) }),
    });
    expect(tooLarge.status).toBe(413);
    expect(code(tooLarge)).toBe("payload_too_large");

    const unknownField = await call("POST", "/v1/auth/otp/request", {
      body: { phone: PHONE_A, admin: true },
    });
    expect(unknownField.status).toBe(400);
    expect(code(unknownField)).toBe("invalid_request");

    const notJson = await call("POST", "/v1/auth/otp/request", {
      raw: "phone=1",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(notJson.status).toBe(400);
  });

  it("signs in with a code, rotates the refresh token and ends the session on reuse", async () => {
    const a = await signIn(PHONE_A);
    const me = await call("GET", "/v1/me", { token: a.accessToken });
    expect(me.status).toBe(200);
    expect(JSON.stringify(me.body)).not.toContain(PHONE_A.slice(-6));

    const rotated = await call("POST", "/v1/auth/refresh", { body: { refreshToken: a.refreshToken } });
    expect(rotated.status).toBe(200);
    const next = rotated.body as Login;
    expect(next.refreshToken).not.toBe(a.refreshToken);
    // The old access token stopped working with the refresh.
    expect((await call("GET", "/v1/me", { token: a.accessToken })).status).toBe(401);

    const reused = await call("POST", "/v1/auth/refresh", { body: { refreshToken: a.refreshToken } });
    expect(reused.status).toBe(401);
    expect(code(reused)).toBe("refresh_token_reused");
    // Reuse revokes the whole session, the new tokens included.
    expect((await call("GET", "/v1/me", { token: next.accessToken })).status).toBe(401);
  });

  it("syncs a vehicle, a report and a service note, and keeps them per account", async () => {
    const a = await signIn(PHONE_A);
    const b = await signIn(PHONE_B);
    const vehicleId = uuid();
    const reportId = uuid();
    const noteId = uuid();
    const pushed = await call("POST", "/v1/sync/push", {
      token: a.accessToken,
      body: {
        changes: [
          {
            kind: "report",
            id: reportId,
            baseVersion: null,
            deleted: false,
            data: {
              vehicleId,
              generatedAt: 1_766_390_000_000,
              title: "Prius",
              vinMasked: "***********123456",
              summary: { totalCodes: 1, worstSeverity: 2, mil: true, reportedDtcCount: 1 },
              content: { sections: [], note: "VIN 1D4GP00R55B123456 in free text" },
            },
          },
          { kind: "vehicle", id: vehicleId, baseVersion: null, deleted: false, data: { name: "Prius" } },
          {
            kind: "serviceNote",
            id: noteId,
            baseVersion: null,
            deleted: false,
            data: {
              vehicleId,
              date: "2026-12-01",
              odometerKm: 152300,
              title: "Oil",
              notes: null,
              costMnt: 180000,
            },
          },
        ],
      },
    });
    expect(pushed.status).toBe(200);
    const results = (pushed.body as { results: { status: string }[] }).results;
    expect(results.map((r) => r.status)).toEqual(["applied", "applied", "applied"]);

    const pulled = await call("GET", "/v1/sync/pull?cursor=0&limit=50", { token: a.accessToken });
    expect(pulled.status).toBe(200);
    const kinds = (pulled.body as { changes: { kind: string }[] }).changes.map((c) => c.kind).sort();
    expect(kinds).toEqual(["report", "serviceNote", "vehicle"]);
    // VIN-like text in a report is masked on the server.
    expect(JSON.stringify(pulled.body)).not.toContain("1D4GP00R55B123456");

    const other = await call("GET", "/v1/sync/pull?cursor=0&limit=50", { token: b.accessToken });
    expect((other.body as { changes: unknown[] }).changes).toEqual([]);
    expect((await call("GET", `/v1/reports/${reportId}`, { token: b.accessToken })).status).toBe(404);
  });

  it("shares a report through a public link until it is revoked", async () => {
    const a = await signIn(PHONE_A);
    const created = await call("POST", "/v1/reports", {
      token: a.accessToken,
      body: {
        generatedAt: 1_766_390_000_000,
        title: "Shared",
        vinMasked: null,
        summary: { totalCodes: 0, worstSeverity: null, mil: false, reportedDtcCount: 0 },
        content: { sections: [] },
      },
    });
    expect(created.status).toBe(201);
    const reportId = (created.body as { id: string }).id;
    const link = await call("POST", `/v1/reports/${reportId}/share-links`, {
      token: a.accessToken,
      body: {},
    });
    expect(link.status).toBe(201);
    const { id: linkId, token } = link.body as { id: string; token: string };

    const view = await call("GET", `/v1/shared/${token}`);
    expect(view.status).toBe(200);
    expect(JSON.stringify(view.body)).not.toContain(a.userId);

    expect(
      (await call("DELETE", `/v1/reports/${reportId}/share-links/${linkId}`, { token: a.accessToken }))
        .status,
    ).toBe(204);
    expect((await call("GET", `/v1/shared/${token}`)).status).toBe(404);
    expect((await call("GET", "/v1/shared/not-a-token")).status).toBe(404);
  });

  it("limits sign-in codes per phone with 429 and Retry-After", async () => {
    const phone = "+97695550001";
    let last: Answer | null = null;
    for (let i = 0; i < 20; i++) {
      last = await call("POST", "/v1/auth/otp/request", { body: { phone } });
      if (last.status === 429) break;
      app.clock.advance(61_000); // past the resend cooldown, inside the hour
    }
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("answers an unknown route with a JSON 404", async () => {
    const a = await signIn(PHONE_A);
    const res = await call("GET", "/v1/nowhere", { token: a.accessToken });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});
