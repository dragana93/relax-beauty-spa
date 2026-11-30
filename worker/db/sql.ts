// The only way the Worker talks to the database (Supabase Postgres).
// Production uses postgres.js over Supabase's connection pooler; tests pass an in-memory
// Postgres (PGlite) through the same small interface.
import postgres from 'postgres';

export interface Sql {
  /** Runs one statement with $1, $2 … parameters and returns its rows. */
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  /** Runs `fn` in one transaction: everything is saved, or nothing is. */
  transaction<R>(fn: (tx: Sql) => Promise<R>): Promise<R>;
}

/** Postgres error details, whichever driver raised the error. */
export function pgError(error: unknown): { code?: string; constraint?: string } {
  if (!error || typeof error !== 'object') return {};
  const e = error as { code?: unknown; constraint_name?: unknown; constraint?: unknown };
  return {
    code: typeof e.code === 'string' ? e.code : undefined,
    constraint:
      typeof e.constraint_name === 'string'
        ? e.constraint_name
        : typeof e.constraint === 'string'
          ? e.constraint
          : undefined,
  };
}

type PgClient = postgres.Sql | postgres.TransactionSql;

function wrap(client: PgClient): Sql {
  return {
    async query<T>(text: string, params: unknown[] = []) {
      return (await client.unsafe(text, params as postgres.ParameterOrJSON<never>[])) as T[];
    },
    async transaction<R>(fn: (tx: Sql) => Promise<R>) {
      if (!('begin' in client)) return fn(wrap(client)); // already inside a transaction
      return (await client.begin((tx) => fn(wrap(tx)))) as R;
    },
  };
}

export interface DbEnv {
  /**
   * Cloudflare Hyperdrive in front of Supabase (production). Hyperdrive keeps the encrypted
   * connection to Supabase itself; the Worker reaches it inside Cloudflare without TLS, because
   * Workers reject Supabase's certificate (its own CA: "UnknownIssuer"). Locally it points at the
   * local database.
   */
  HYPERDRIVE?: { connectionString: string };
  /** A direct connection string, used when there is no Hyperdrive binding. */
  DATABASE_URL?: string;
  /** Tests inject a ready database here instead of DATABASE_URL. */
  DB?: Sql;
}

/**
 * Opens a connection for one piece of work and closes it afterwards. A Worker cannot reuse a
 * connection across requests, so every request, background task and cron run uses its own.
 */
export async function useDb<R>(env: DbEnv, fn: (db: Sql) => Promise<R>): Promise<R> {
  if (env.DB) return fn(env.DB);
  const url = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!url) throw new Error('No database: set the HYPERDRIVE binding or DATABASE_URL');
  const client = postgres(url, {
    // Direct connections to Supabase must be encrypted, so the password never travels in plain
    // text. Hyperdrive encrypts its own connection to Supabase.
    ssl: /\.supabase\.(com|co)[:/]/.test(url) ? 'require' : false,
    prepare: false, // required by Supabase's transaction pooler
    max: 1,
    fetch_types: false,
    connect_timeout: 10,
  });
  try {
    return await fn(wrap(client));
  } finally {
    await client.end({ timeout: 5 });
  }
}
