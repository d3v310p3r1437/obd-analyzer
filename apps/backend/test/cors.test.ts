import "reflect-metadata";
import type { AddressInfo } from "node:net";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpApp } from "../src/nest/http-app.js";
import { createTestApp } from "./helpers.js";

/** CORS_ALLOWED_ORIGINS over real HTTP: exact origins only, preflight answered before the auth guard. */

const WEB = "https://obda-pilot.vercel.app";

async function serve(overrides: Record<string, string>) {
  const http: NestExpressApplication = await createHttpApp(createTestApp(overrides).services);
  await http.listen(0, "127.0.0.1");
  const { port } = http.getHttpServer().address() as AddressInfo;
  return { http, base: `http://127.0.0.1:${port}` };
}

describe("CORS", () => {
  let on: { http: NestExpressApplication; base: string };
  let off: { http: NestExpressApplication; base: string };

  beforeAll(async () => {
    on = await serve({ CORS_ALLOWED_ORIGINS: WEB });
    off = await serve({});
  });

  afterAll(async () => {
    await on?.http.close();
    await off?.http.close();
  });

  const preflight = (base: string, origin: string) =>
    fetch(`${base}/v1/me`, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    });

  it("answers a preflight from a listed origin, without credentials", async () => {
    const res = await preflight(on.base, WEB);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(WEB);
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(res.headers.get("access-control-allow-headers")).toContain("X-Obda-Step-Up");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("vary")).toContain("Origin");
  });

  it("adds the origin to normal answers, errors included, and exposes Retry-After", async () => {
    const res = await fetch(`${on.base}/v1/me`, { headers: { origin: WEB } });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(WEB);
    expect(res.headers.get("access-control-expose-headers")).toBe("Retry-After");
  });

  it("gives other origins, and every origin by default, no CORS headers", async () => {
    for (const res of [
      await preflight(on.base, "https://evil.example"),
      await preflight(off.base, WEB),
      await fetch(`${on.base}/v1/me`, { headers: { origin: "https://evil.example" } }),
      await fetch(`${off.base}/v1/me`, { headers: { origin: WEB } }),
    ]) {
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.status).not.toBe(204);
    }
  });
});
