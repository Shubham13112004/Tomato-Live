/**
 * Database access.
 *
 * Two adapters, one PostgreSQL dialect:
 *   * PgAdapter      -> real Postgres via `pg` (production, concurrency via row locks)
 *   * PgliteAdapter  -> embedded Postgres (WASM) for zero-config runs and tests
 *
 * PGlite talks to a single connection, so every statement is funneled through
 * an async mutex; transactions use BEGIN/COMMIT while holding that mutex. That
 * makes embedded-mode writes strictly serialised (which is exactly what a
 * single-process deployment needs) while still exercising the same production
 * SQL and the same row-locking logic.
 */
import { mkdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { Config } from '../config.js';
import { SCHEMA_SQL } from './schema.js';

pg.types.setTypeParser(20, (value: string) => Number(value)); // BIGINT -> number
pg.types.setTypeParser(1700, (value: string) => Number(value)); // NUMERIC -> number

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Db extends Queryable {
  readonly kind: 'pglite' | 'postgres';
  exec(sql: string): Promise<void>;
  tx<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  healthy(): Promise<boolean>;
  info(): Record<string, unknown>;
}

export async function q1<T>(db: Queryable, sql: string, params?: unknown[]): Promise<T | null> {
  const { rows } = await db.query<T>(sql, params);
  return rows[0] ?? null;
}

async function migrate(db: Db): Promise<void> {
  await db.exec(SCHEMA_SQL);
  await db.query(
    `INSERT INTO app_meta (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    ['schema_version', '1'],
  );
}

/** Simple promise-chain mutex. */
function createMutex() {
  let tail: Promise<unknown> = Promise.resolve();
  return async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

class PgliteAdapter implements Db {
  readonly kind = 'pglite' as const;
  readonly #db: PGlite;
  readonly #withLock = createMutex();
  readonly #dir: string;

  constructor(db: PGlite, dir: string) {
    this.#db = db;
    this.#dir = dir;
  }

  static async open(dir: string): Promise<PgliteAdapter> {
    const mem = dir === 'memory' || dir === ':memory:';
    if (!mem) mkdirSync(dir, { recursive: true });
    const instance = mem ? await PGlite.create() : await PGlite.create(dir);
    const adapter = new PgliteAdapter(instance, dir);
    await migrate(adapter);
    return adapter;
  }

  async #raw<T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    if (params.length === 0) {
      const res = await this.#db.query(sql);
      const rows = res.rows as T[];
      return { rows, rowCount: res.affectedRows ?? rows.length };
    }
    const res = await this.#db.query(sql, params as never[]);
    const rows = res.rows as T[];
    return { rows, rowCount: res.affectedRows ?? rows.length };
  }

  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.#withLock(() => this.#raw<T>(sql, params));
  }

  async exec(sql: string): Promise<void> {
    await this.#withLock(() => this.#db.exec(sql));
  }

  async tx<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.#withLock(async () => {
      await this.#db.exec('BEGIN');
      try {
        const result = await fn({ query: <R>(sql: string, params?: unknown[]) => this.#raw<R>(sql, params) });
        await this.#db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          await this.#db.exec('ROLLBACK');
        } catch {
          // connection already broken; nothing else to do
        }
        throw error;
      }
    });
  }

  async close(): Promise<void> {
    await this.#db.close();
  }

  async healthy(): Promise<boolean> {
    try {
      await this.query('SELECT 1 AS ok');
      return true;
    } catch {
      return false;
    }
  }

  info(): Record<string, unknown> {
    return { driver: 'pglite', dataDir: this.#dir, engine: 'PostgreSQL (WASM)' };
  }
}

class PgAdapter implements Db {
  readonly kind = 'postgres' as const;
  readonly #pool: pg.Pool;
  readonly #url: string;

  constructor(pool: pg.Pool, url: string) {
    this.#pool = pool;
    this.#url = url;
  }

  static async open(config: Config): Promise<PgAdapter> {
    const pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: config.dbPoolMax,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      application_name: 'tomato-live',
      ssl: config.databaseUrl && !config.databaseUrl.includes('localhost') ? { rejectUnauthorized: false } : undefined,
    });
    const adapter = new PgAdapter(pool, config.databaseUrl ?? '');
    await migrate(adapter);
    return adapter;
  }

  async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    const res = await this.#pool.query(sql, params as never[]);
    return { rows: res.rows as T[], rowCount: res.rowCount ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    await this.#pool.query(sql);
  }

  async tx<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn({
        query: async <R>(sql: string, params?: unknown[]) => {
          const res = await client.query(sql, params as never[]);
          return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  async healthy(): Promise<boolean> {
    try {
      await this.query('SELECT 1 AS ok');
      return true;
    } catch {
      return false;
    }
  }

  info(): Record<string, unknown> {
    let host = 'unknown';
    try {
      host = new URL(this.#url).host;
    } catch {
      host = 'invalid-url';
    }
    return { driver: 'postgres', host, poolMax: (this.#pool as unknown as { options: { max: number } }).options.max };
  }
}

export async function createDb(config: Config): Promise<Db> {
  if (config.databaseUrl) return PgAdapter.open(config);
  return PgliteAdapter.open(config.pgliteDir);
}
