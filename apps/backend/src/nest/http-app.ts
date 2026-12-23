import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { AppServices } from "../app.js";
import {
  type HttpRequestLike,
  type HttpResponseLike,
  MAX_REQUEST_BODY_BYTES,
  sendError,
  toErrorResponse,
} from "../http/http-core.js";
import { type CorsRequestLike, type CorsResponseLike, corsMiddleware } from "../http/cors.js";
import { AppModule } from "./app.module.js";

/**
 * The HTTP application around the wired services: security headers, no caching, JSON bodies with a size
 * limit and generic error answers. main.ts listens with it; the end-to-end test drives the same app.
 */
export async function createHttpApp(services: AppServices): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(services), {
    bodyParser: false,
    logger: ["error", "warn"],
  });
  // Helmet-equivalent headers (nosniff, no-referrer, CSP, ...) and no X-Powered-By, on every response.
  app.useSecurityHeaders();
  // CORS_ALLOWED_ORIGINS (default none): before routing, so a preflight never reaches the auth guard.
  const cors = corsMiddleware(services.config.corsAllowedOrigins);
  app.use((req: CorsRequestLike, res: CorsResponseLike, next: () => void) => cors(req, res, next));
  app.use((_req: HttpRequestLike, res: HttpResponseLike, next: () => void) => {
    // Responses carry personal data and tokens: never cache them.
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // JSON only, with a size limit. Body parser errors (too large, malformed) are answered by the error
  // middleware below with a generic code; they never reach Express' default HTML error page.
  app.useBodyParser("json", { limit: MAX_REQUEST_BODY_BYTES });
  app.use((err: unknown, _req: HttpRequestLike, res: HttpResponseLike, _next: () => void) => {
    sendError(res, toErrorResponse(err, services.logger));
  });
  return app;
}
