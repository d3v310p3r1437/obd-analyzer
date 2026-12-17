import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { loadKnowledgeBase } from "@obda/diag-ai/node";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createServices } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import {
  type HttpRequestLike,
  type HttpResponseLike,
  MAX_REQUEST_BODY_BYTES,
  sendError,
  toErrorResponse,
} from "./http/http-core.js";
import { AppModule } from "./nest/app.module.js";
import { jsonLogger } from "./shared/logger.js";

/**
 * HTTP server entry point: `pnpm --filter @obda/backend start`. Refuses to start in production until the
 * owner decisions it depends on are made (SMS provider, PostgreSQL hosting); see README.md.
 */
async function main(): Promise<void> {
  const logger = jsonLogger;
  const config = loadConfig(process.env);
  if (config.serverSecretEphemeral) {
    logger.warn("SERVER_SECRET not set: using a random one (development only; sessions end on restart)");
  }
  const kb = await loadKnowledgeBase(config.ai.kbDataDir ?? undefined);
  const services = createServices(config, { logger, kb });

  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(services), {
    bodyParser: false,
    logger: ["error", "warn"],
  });
  // Helmet-equivalent headers (nosniff, no-referrer, CSP, ...) and no X-Powered-By, on every response.
  app.useSecurityHeaders();
  app.use((_req: HttpRequestLike, res: HttpResponseLike, next: () => void) => {
    // Responses carry personal data and tokens: never cache them.
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // JSON only, with a size limit. Body parser errors (too large, malformed) are answered by the error
  // middleware below with a generic code; they never reach Express' default HTML error page.
  app.useBodyParser("json", { limit: MAX_REQUEST_BODY_BYTES });
  app.use((err: unknown, _req: HttpRequestLike, res: HttpResponseLike, _next: () => void) => {
    sendError(res, toErrorResponse(err, logger));
  });
  app.enableShutdownHooks();

  await app.listen(config.port, config.host);
  logger.info("backend listening", {
    host: config.host,
    port: config.port,
    env: config.env,
    sms: services.sms.name,
    dataStore: config.dataStore,
    ai: services.ai.provider,
    kbEntries: services.ai.kbSize,
  });
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    // Problems name variables, never their values.
    jsonLogger.error("configuration refused", { problems: err.problems.join(" | ") });
  } else {
    jsonLogger.error("startup failed", { error: err instanceof Error ? err.name : typeof err });
  }
  process.exit(1);
});
