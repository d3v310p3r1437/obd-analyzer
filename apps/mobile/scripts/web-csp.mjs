// Build step of the web/PWA build (`pnpm --filter @obda/mobile build:web`, after `expo export`): narrows the
// Content-Security-Policy's connect-src in dist-web/index.html from "any https/wss host" to this build's API
// origin (EXPO_PUBLIC_API_URL), so an injected script cannot send tokens or data anywhere else.
// Security review 2026-12. The loopback WebSocket of the development simulator (obdsim) stays allowed.
// The web host must still send CSP `frame-ancestors 'none'` and HSTS as real headers (a <meta> CSP cannot
// carry frame-ancestors): apps/mobile/vercel.json, docs/deploy/pilot-free-cloud.md.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { argv, env, exit, stderr, stdout } from "node:process";
import { URL, fileURLToPath } from "node:url";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEV_SIMULATOR = "ws://localhost:* ws://127.0.0.1:*";

/**
 * The origin of EXPO_PUBLIC_API_URL for connect-src, or null when unset. https only; plain http only to a
 * loopback host (development). Throws for anything else, so a bad value fails the build.
 */
export function apiOriginOf(raw) {
  const value = (raw ?? "").trim();
  if (value.length === 0) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("EXPO_PUBLIC_API_URL is not a URL");
  }
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("EXPO_PUBLIC_API_URL must be https (http only for a loopback host)");
  }
  if (url.username !== "" || url.password !== "")
    throw new Error("EXPO_PUBLIC_API_URL must not carry credentials");
  return url.origin;
}

/** The connect-src directive inside the CSP <meta>'s content attribute (not in a comment). */
const CONNECT_SRC = /(http-equiv="Content-Security-Policy"\s+content="[^"]*?)connect-src [^;"]*/;

/**
 * Replaces the connect-src directive of the CSP <meta> in `html` with `'self'`, the API origin (if any) and
 * the simulator's loopback WebSocket. Throws when the page has no such directive (never ship the wide one).
 */
export function restrictConnectSrc(html, apiOrigin) {
  if (!CONNECT_SRC.test(html)) throw new Error("index.html has no connect-src directive to restrict");
  const sources = ["'self'", ...(apiOrigin === null ? [] : [apiOrigin]), DEV_SIMULATOR].join(" ");
  return html.replace(CONNECT_SRC, (_, before) => `${before}connect-src ${sources}`);
}

async function main() {
  const dir = argv[2] ?? "dist-web";
  const file = join(dir, "index.html");
  const origin = apiOriginOf(env.EXPO_PUBLIC_API_URL);
  const html = await readFile(file, "utf8");
  await writeFile(file, restrictConnectSrc(html, origin));
  stdout.write(`web CSP: connect-src limited to ${origin ?? "this origin"} (+ loopback simulator)\n`);
}

if (argv[1] !== undefined && fileURLToPath(import.meta.url) === argv[1]) {
  main().catch((err) => {
    stderr.write(`web CSP: ${err instanceof Error ? err.message : String(err)}\n`);
    exit(1);
  });
}
