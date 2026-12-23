import { migrate } from "./adapters/postgres/migrations.js";
import { openPostgres } from "./adapters/postgres/pool.js";
import { jsonLogger } from "./shared/logger.js";

/**
 * `pnpm --filter @obda/backend db:migrate`: applies the missing migrations (apps/backend/sql/) to
 * DATABASE_URL and exits. For production, where DB_MIGRATE_ON_START defaults to off.
 */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    jsonLogger.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const pg = await openPostgres({ url, poolMax: 1 }, (name) =>
    jsonLogger.warn("postgres idle connection error", { error: name }),
  );
  try {
    const result = await migrate(pg.db);
    jsonLogger.info("database migrations", {
      applied: result.applied.join(",") || "none",
      withoutExtension: result.withoutExtension.join(",") || "none",
      alreadyApplied: result.alreadyApplied.length,
    });
  } finally {
    await pg.end();
  }
}

main().catch((err: unknown) => {
  // The error name only: a driver message may contain the host or user.
  jsonLogger.error("migration failed", { error: err instanceof Error ? err.name : typeof err });
  process.exit(1);
});
