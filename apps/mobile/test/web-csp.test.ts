import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { apiOriginOf, restrictConnectSrc } from "../scripts/web-csp.mjs";

const html = () => readFile(new URL("../public/index.html", import.meta.url), "utf8");
const connectSrc = (page: string) => /connect-src ([^;"]*)/.exec(page)?.[1] ?? "";

describe("web build CSP (scripts/web-csp.mjs)", () => {
  it("limits connect-src to the API origin and the loopback simulator", async () => {
    const page = restrictConnectSrc(await html(), apiOriginOf("https://obda-pilot-api.onrender.com/"));
    expect(connectSrc(page)).toBe(
      "'self' https://obda-pilot-api.onrender.com ws://localhost:* ws://127.0.0.1:*",
    );
    expect(connectSrc(page)).not.toMatch(/(^| )(https|wss):( |$)/);
    // The rest of the policy is untouched.
    expect(page).toContain("script-src 'self'");
    expect(page).toContain("object-src 'none'");
  });

  it("without an API URL only this origin and the simulator remain", async () => {
    expect(connectSrc(restrictConnectSrc(await html(), apiOriginOf(undefined)))).toBe(
      "'self' ws://localhost:* ws://127.0.0.1:*",
    );
  });

  it("takes the origin only, https only (http for loopback), and fails the build otherwise", () => {
    expect(apiOriginOf("https://api.example.mn/v1")).toBe("https://api.example.mn");
    expect(apiOriginOf("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(() => apiOriginOf("http://api.example.mn")).toThrow();
    expect(() => apiOriginOf("https://user:pw@api.example.mn")).toThrow();
    expect(() => apiOriginOf("not a url")).toThrow();
    expect(() => restrictConnectSrc("<html></html>", null)).toThrow();
  });

  it("the source page keeps a connect-src for the build step to narrow", async () => {
    expect(connectSrc(await html())).toContain("'self'");
  });
});
