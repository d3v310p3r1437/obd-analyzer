import type { DynamicModule } from "@nestjs/common";
import { APP_FILTER, APP_GUARD, Reflector } from "@nestjs/core";
import { Api } from "../http/api.js";
import type { AppServices } from "../app.js";
import { API, AuthGuard } from "./auth.guard.js";
import { CONTROLLERS } from "./controllers.js";
import { ApiExceptionFilter } from "./exception.filter.js";

/**
 * Root module. Built from already-wired services (src/app.ts), so Nest's DI only hands the `Api` to the
 * controllers; guard and filter are factory providers and need no reflection metadata.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Nest modules are classes by design.
export class AppModule {
  static forRoot(services: AppServices): DynamicModule {
    const api = new Api(services);
    return {
      module: AppModule,
      controllers: CONTROLLERS,
      providers: [
        { provide: API, useValue: api },
        {
          provide: APP_GUARD,
          useFactory: (reflector: Reflector) => new AuthGuard(reflector, api),
          inject: [Reflector],
        },
        { provide: APP_FILTER, useFactory: () => new ApiExceptionFilter(services.logger) },
      ],
    };
  }
}
