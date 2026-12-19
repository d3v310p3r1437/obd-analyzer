import type { SqlClient, SqlTransactionalClient } from "../../ports/sql.js";

/** What `pg.Pool` offers and the adapters need. */
export interface PoolLike extends SqlClient {
  connect(): Promise<SqlClient & { release(err?: Error | boolean): void }>;
}

/**
 * Adds `transaction()` to a pool: BEGIN … COMMIT on one pooled connection, ROLLBACK when `fn` throws. A
 * connection whose ROLLBACK failed is destroyed instead of being returned to the pool.
 */
export function pgTransactional(pool: PoolLike): SqlTransactionalClient {
  return {
    query: (text, values) => pool.query(text, values),
    async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        client.release();
        return result;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
          client.release();
        } catch {
          client.release(true);
        }
        throw err;
      }
    },
  };
}

export interface PostgresOptions {
  /** postgres:// URL. Secret (may hold a password): never logged. TLS comes from its `sslmode`. */
  url: string;
  poolMax: number;
}

export interface PostgresHandle {
  db: SqlTransactionalClient;
  end(): Promise<void>;
}

/**
 * Opens a `pg` pool. The driver is loaded only here, so the default in-memory setup never imports it.
 * Pool errors on idle connections are reported by error name only (the message may hold the host).
 */
export async function openPostgres(
  options: PostgresOptions,
  onIdleError: (name: string) => void,
): Promise<PostgresHandle> {
  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString: options.url,
    max: options.poolMax,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 30_000,
    application_name: "obda-backend",
  });
  pool.on("error", (err: Error) => onIdleError(err.name));
  return { db: pgTransactional(pool), end: () => pool.end() };
}
