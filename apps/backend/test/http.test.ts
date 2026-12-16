import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type HttpResponseLike,
  authOf,
  bearerToken,
  parseInput,
  sendError,
  statusResponse,
  toErrorResponse,
} from "../src/http/http-core.js";
import { ApiError, tooManyRequests } from "../src/shared/errors.js";
import { PHONE_A, RecordingLogger, createTestApp, errorCode, login } from "./helpers.js";

describe("HTTP helpers", () => {
  it("parses bearer tokens strictly", () => {
    expect(bearerToken("Bearer at_abc-DEF_123")).toBe("at_abc-DEF_123");
    expect(() => bearerToken(undefined)).toThrow(ApiError);
    expect(() => bearerToken("Basic dXNlcjpwYXNz")).toThrow(ApiError);
    expect(() => bearerToken("Bearer ")).toThrow(ApiError);
    expect(() => bearerToken("Bearer a b")).toThrow(ApiError);
  });

  it("authOf refuses a request the guard did not authenticate", () => {
    expect(() => authOf({ headers: {} })).toThrow(ApiError);
  });

  it("validation errors name fields, never values", () => {
    const schema = z.strictObject({ phone: z.string().max(5) });
    try {
      parseInput(schema, { phone: "+97699112233" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const e = err as ApiError;
      expect(e.status).toBe(400);
      expect(e.code).toBe("invalid_request");
      expect(e.message).toContain("phone");
      expect(e.message).not.toContain("99112233");
    }
  });

  it("maps errors without leaking internals", () => {
    const logger = new RecordingLogger();
    const internal = new Error("database password is hunter2 at /srv/app.ts:12");
    const res = toErrorResponse(internal, logger);
    expect(res).toEqual({ status: 500, headers: {}, body: { error: { code: "internal_error" } } });
    expect(logger.text()).not.toContain("hunter2");

    expect(toErrorResponse(tooManyRequests(12.2), logger)).toEqual({
      status: 429,
      headers: { "Retry-After": "13" },
      body: { error: { code: "rate_limited" } },
    });
    // body-parser style errors
    const tooLarge = Object.assign(new Error("request entity too large"), { status: 413, expose: true });
    expect(toErrorResponse(tooLarge, logger).body).toEqual({ error: { code: "payload_too_large" } });
    const badJson = Object.assign(new Error("Unexpected token } in JSON at position 7"), {
      status: 400,
      expose: true,
    });
    expect(toErrorResponse(badJson, logger)).toEqual({
      status: 400,
      headers: {},
      body: { error: { code: "bad_request" } },
    });
    expect(statusResponse(404).body.error.code).toBe("not_found");
    expect(statusResponse(503).status).toBe(500);
  });

  it("sendError writes status, headers and body once", () => {
    const calls: unknown[] = [];
    const res: HttpResponseLike = {
      status(code) {
        calls.push(["status", code]);
        return res;
      },
      setHeader(name, value) {
        calls.push(["header", name, value]);
      },
      json(body) {
        calls.push(["json", body]);
      },
    };
    sendError(res, toErrorResponse(tooManyRequests(1), new RecordingLogger()));
    expect(calls).toEqual([
      ["header", "Retry-After", "1"],
      ["status", 429],
      ["json", { error: { code: "rate_limited" } }],
    ]);
  });
});

describe("Api", () => {
  it("requires a valid bearer token for private methods", async () => {
    const app = createTestApp();
    expect(await errorCode(app.api.authenticate(undefined))).toBe("401 unauthorized");
    expect(await errorCode(app.api.authenticate("Bearer at_" + "x".repeat(43)))).toBe("401 invalid_token");
  });

  it("runs the full login flow and refresh through the API", async () => {
    const app = createTestApp();
    const ip = app.api.clientIp({
      headers: { "x-forwarded-for": "1.2.3.4" },
      socket: { remoteAddress: "10.0.0.1" },
    });
    // TRUST_PROXY_HOPS defaults to 0: the header is ignored.
    expect(ip).toBe("10.0.0.1");
    await app.api.requestOtp({ phone: "99112233" }, ip);
    const login1 = await app.api.verifyOtp(
      { phone: "99112233", code: app.sms.lastCodeFor(PHONE_A), deviceName: "Pixel" },
      ip,
    );
    expect(login1.isNewUser).toBe(true);
    const auth = await app.api.authenticate(`Bearer ${login1.accessToken}`);
    expect((await app.api.me(auth)).phoneMasked).toBe("+976****2233");
    const next = await app.api.refresh({ refreshToken: login1.refreshToken });
    await app.api.authenticate(`Bearer ${next.accessToken}`);
    expect(await errorCode(app.api.verifyOtp({ phone: "99112233", code: "12345" }, ip))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(app.api.requestOtp({ phone: "99112233", extra: 1 }, ip))).toBe(
      "400 invalid_request",
    );
  });

  it("trusts X-Forwarded-For only behind configured proxies", () => {
    const app = createTestApp({ TRUST_PROXY_HOPS: "1" });
    const req = { headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" }, socket: { remoteAddress: "10.0.0.1" } };
    expect(app.api.clientIp(req)).toBe("5.6.7.8");
  });

  it("logout through the API ends the session", async () => {
    const app = createTestApp();
    const { tokens } = await login(app, PHONE_A);
    const auth = await app.api.authenticate(`Bearer ${tokens.accessToken}`);
    await app.api.logout(auth);
    expect(await errorCode(app.api.authenticate(`Bearer ${tokens.accessToken}`))).toBe("401 invalid_token");
  });
});
