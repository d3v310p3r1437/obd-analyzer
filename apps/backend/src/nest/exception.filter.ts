import type { ArgumentsHost, ExceptionFilter } from "@nestjs/common";
import { Catch, HttpException } from "@nestjs/common";
import {
  type ErrorResponse,
  type HttpResponseLike,
  sendError,
  statusResponse,
  toErrorResponse,
} from "../http/http-core.js";
import type { Logger } from "../shared/logger.js";

/**
 * Global exception filter (APP_FILTER): every error becomes `{ error: { code, message? } }` via
 * `toErrorResponse`. Nest's own HTTP exceptions (e.g. unknown route) keep their 4xx status with a generic
 * code. Stack traces and internal messages never reach the client.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<HttpResponseLike>();
    let response: ErrorResponse;
    if (exception instanceof HttpException) {
      response = statusResponse(exception.getStatus());
      if (response.status >= 500) this.logger.error("http exception", { status: exception.getStatus() });
    } else {
      response = toErrorResponse(exception, this.logger);
    }
    sendError(res, response);
  }
}
