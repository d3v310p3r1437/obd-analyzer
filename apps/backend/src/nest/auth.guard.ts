import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { SetMetadata } from "@nestjs/common";
import type { Reflector } from "@nestjs/core";
import type { Api } from "../http/api.js";
import { type HttpRequestLike, headerValue } from "../http/http-core.js";

/** Injection token of the framework-free `Api` instance. */
export const API = "obda.api";

const IS_PUBLIC = "obda:isPublic";

/**
 * Marks a route as reachable without an access token. Only OTP request/verify, token refresh (the refresh
 * token is the credential) and the share-link view use it; everything else is private by default.
 */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/**
 * Global guard (registered as APP_GUARD): every route requires `Authorization: Bearer <access token>`
 * unless it is marked `@Public()`. Deny by default, so a new controller cannot be exposed by accident.
 */
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly api: Api,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) return true;
    const req = context.switchToHttp().getRequest<HttpRequestLike>();
    req.auth = await this.api.authenticate(headerValue(req.headers.authorization));
    return true;
  }
}
