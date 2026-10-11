import { Connector, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import type { DatabaseConfig } from "./config.js";

export interface QueryResult<Row extends Record<string, unknown> = Record<string, unknown>> {
  rows: Row[];
  rowCount: number;
}

export interface Queryable {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[]
  ): Promise<QueryResult<Row>>;
}

export interface Database extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type DataOwner = { id: string; vaultId?: string };

/** SET LOCAL values live only in this transaction, never on a pooled connection. */
export function userDatabase(db: Database, user: DataOwner): Database {
  const transaction = <T>(fn: (tx: Queryable) => Promise<T>) => db.transaction(async (tx) => {
    await tx.query("SELECT set_config('tbm.user_id', $1, true), set_config('tbm.vault_id', $2, true)", [user.id, user.vaultId ?? ""]);
    return fn(tx);
  });
  return {
    transaction,
    query: (text, values) => transaction(tx => tx.query(text, values)),
    close: async () => {},
  };
}

export async function assertRuntimeDatabase(db: Database, mailWorker = false): Promise<void> {
  const workerRole = await db.query<{member:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='tbm_mail_worker' AND pg_has_role(oid,'MEMBER')) AS member");
  if (workerRole.rows[0]?.member !== mailWorker) throw new Error('API and mail worker database roles must be separate.');
  const role = await db.query<{ unsafe: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb) AND pg_has_role(oid, 'MEMBER')) AS unsafe"
  );
  const tables = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean; owner: boolean }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, (pg_has_role(c.relowner, 'MEMBER') OR has_table_privilege(c.oid, 'TRUNCATE')) AS owner
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname IN ('cipher_objects', 'records', 'record_revisions', 'revision_objects', 'vault_key_bundles', 'workplace_employees', 'tbm_signature_batches', 'tbm_signature_requests', 'tbm_signature_receipts', 'tbm_delivery_attempts')`
  );
  if (role.rows[0]?.unsafe !== false || tables.rows.length !== 10 ||
      tables.rows.some(row => row.owner || !row.relrowsecurity || !row.relforcerowsecurity)) {
    throw new Error("The API requires a non-owner, non-bypass database role and all ten forced RLS policies.");
  }
  const legacy = await db.query<{ count: string | number }>(
    "SELECT count(*) AS count FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid IN ('public.app_users'::regclass, 'public.registration_requests'::regclass, 'public.auth_challenges'::regclass) AND conname IN ('app_users_email_encrypted', 'app_users_lookup_private', 'registration_email_encrypted', 'registration_lookup_private', 'registration_name_encrypted', 'registration_organization_encrypted', 'challenge_email_encrypted', 'challenge_lookup_private', 'challenge_metadata_empty') AND convalidated"
  );
  if (Number(legacy.rows[0]?.count) !== 9) throw new Error("Account encryption migration must complete before API startup.");
  const managed = await db.query<{ ready: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.vault_key_bundles'::regclass AND conname = 'vault_managed_recovery_encrypted' AND convalidated) AS ready"
  );
  if (!managed.rows[0]?.ready) throw new Error("Managed vault encryption migration must complete before API startup.");
}

function pgQueryable(client: Pool | PoolClient): Queryable {
  return {
    async query<Row extends Record<string, unknown>>(text: string, values: readonly unknown[] = []) {
      const result = await client.query<Row>(text, [...values]);
      return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length };
    }
  };
}

export class PostgresDatabase implements Database {
  constructor(private readonly pool: Pool, private readonly connector?: Connector) {
    // An idle client can fail (e.g. a Cloud SQL failover); without a listener
    // pg-pool's 'error' event would terminate the process.
    pool.on("error", (error) => {
      console.error(JSON.stringify({ event: "pg_pool_error", code: (error as { code?: string }).code ?? "unknown" }));
    });
  }

  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values: readonly unknown[] = []
  ): Promise<QueryResult<Row>> {
    return pgQueryable(this.pool).query<Row>(text, values);
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(pgQueryable(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The original error has more diagnostic value and remains the one we throw.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
    this.connector?.close();
  }
}

// Request-serving limits: a stuck lock or statement fails fast as a retryable
// 503 instead of holding a Cloud Run request slot. Jobs and migrations omit them.
const REQUEST_LIMITS: PoolConfig = {
  connectionTimeoutMillis: 10_000,
  options: "-c statement_timeout=20000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000"
};

export async function createPostgresDatabase(
  config: DatabaseConfig,
  { requestLimits = false }: { requestLimits?: boolean } = {}
): Promise<PostgresDatabase> {
  const limits = requestLimits ? REQUEST_LIMITS : {};
  if (config.kind === "url") {
    return new PostgresDatabase(
      new Pool({ connectionString: config.connectionString, max: 10, idleTimeoutMillis: 30_000, ...limits })
    );
  }

  const connector = new Connector();
  try {
    const connectorOptions = await connector.getOptions({
      instanceConnectionName: config.instanceConnectionName,
      ipType: config.ipType === "PUBLIC" ? IpAddressTypes.PUBLIC : IpAddressTypes.PRIVATE
    });
    const poolConfig: PoolConfig = {
      ...connectorOptions,
      database: config.database,
      user: config.user,
      password: config.password,
      max: 10,
      idleTimeoutMillis: 30_000,
      ...limits
    };
    return new PostgresDatabase(new Pool(poolConfig), connector);
  } catch (error) {
    connector.close();
    throw error;
  }
}

export function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "23505";
}
