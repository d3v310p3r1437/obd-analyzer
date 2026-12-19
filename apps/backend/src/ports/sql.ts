/**
 * The part of a PostgreSQL client the SQL adapters use. `pg`'s `Pool` and `PoolClient` match it
 * structurally, so tests can pass a fake and only src/adapters/postgres/pool.ts loads the driver. Every
 * query is parameterised: no value is ever spliced into SQL text.
 */
export interface SqlClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }>;
}

/** A client that can run several statements as one transaction (`pg`: `pool.connect()`). */
export interface SqlTransactionalClient extends SqlClient {
  transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T>;
}
