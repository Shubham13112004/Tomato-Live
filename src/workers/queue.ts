/**
 * Durable job queue backed by the `jobs` table.
 *
 * The HTTP layer only ever calls `enqueue()`; execution happens in worker
 * loops inside the process (so dispatch is never in the request path). The
 * claim statement is a single atomic UPDATE..WHERE id=(SELECT ... LIMIT 1), so
 * two workers can never pick up the same job. On Postgres we add
 * `FOR UPDATE SKIP LOCKED` to keep that true across multiple instances.
 */
import { newId } from '../lib/ids.js';
import type { Db } from '../db/index.js';

export interface JobRow {
  id: string;
  type: string;
  payload: string;
  run_at: number;
  status: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';
  attempts: number;
  max_attempts: number;
  dedupe_key: string | null;
  locked_by: string | null;
  locked_at: number | null;
  finished_at: number | null;
  last_error: string | null;
  created_at: number;
}

export type JobHandler = (payload: Record<string, unknown>, job: JobRow) => Promise<void>;

export interface QueueOptions {
  concurrency: number;
  pollMs: number;
  jobTimeoutMs: number;
  workerId: string;
}

interface Logger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
}

export class JobQueue {
  readonly #db: Db;
  readonly #log: Logger;
  readonly #options: QueueOptions;
  readonly #handlers = new Map<string, JobHandler>();
  #active = 0;
  #running = false;
  #timer: NodeJS.Timeout | null = null;
  #completed = 0;
  #failed = 0;
  #claimed = 0;

  constructor(db: Db, log: Logger, options: Partial<QueueOptions> = {}) {
    this.#db = db;
    this.#log = log;
    this.#options = {
      concurrency: 8,
      pollMs: 100,
      jobTimeoutMs: 30_000,
      workerId: `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
      ...options,
    };
  }

  register(type: string, handler: JobHandler): void {
    this.#handlers.set(type, handler);
  }

  async enqueue(
    type: string,
    payload: Record<string, unknown>,
    opts: { runAt?: number; maxAttempts?: number; dedupeKey?: string } = {},
  ): Promise<string> {
    const id = newId('job');
    const now = Date.now();
    await this.#db.query(
      `INSERT INTO jobs (id, type, payload, run_at, status, attempts, max_attempts, created_at, dedupe_key)
       VALUES ($1,$2,$3,$4,'PENDING',0,$5,$6,$7)
       ON CONFLICT DO NOTHING`,
      [id, type, JSON.stringify(payload), opts.runAt ?? now, opts.maxAttempts ?? 5, now, opts.dedupeKey ?? null],
    );
    return id;
  }

  async claim(): Promise<JobRow | null> {
    const now = Date.now();
    const lockClause = this.#db.kind === 'postgres' ? 'FOR UPDATE SKIP LOCKED' : '';
    const { rows } = await this.#db.query<JobRow>(
      `UPDATE jobs
          SET status = 'RUNNING', locked_by = $1, locked_at = $2, attempts = attempts + 1
        WHERE id = (
          SELECT id FROM jobs
           WHERE status = 'PENDING' AND run_at <= $2
           ORDER BY run_at ASC, created_at ASC
           LIMIT 1 ${lockClause}
        )
        RETURNING *`,
      [this.#options.workerId, now],
    );
    const job = rows[0] ?? null;
    if (job) this.#claimed += 1;
    return job;
  }

  async #execute(job: JobRow): Promise<void> {
    const handler = this.#handlers.get(job.type);
    if (!handler) {
      await this.#finish(job, 'FAILED', `no handler registered for job type ${job.type}`);
      this.#failed += 1;
      return;
    }
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(job.payload) as Record<string, unknown>;
    } catch {
      await this.#finish(job, 'FAILED', 'payload is not valid JSON');
      this.#failed += 1;
      return;
    }
    try {
      await this.#withTimeout(handler(payload, job), this.#options.jobTimeoutMs);
      await this.#finish(job, 'DONE');
      this.#completed += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const retryable = job.attempts < job.max_attempts;
      if (retryable) {
        const backoff = Math.min(10_000, 250 * 2 ** job.attempts);
        await this.#db.query(
          `UPDATE jobs SET status='PENDING', run_at=$2, locked_by=NULL, locked_at=NULL, last_error=$3 WHERE id=$1`,
          [job.id, Date.now() + backoff, message],
        );
        this.#log.warn({ job_id: job.id, type: job.type, attempt: job.attempts, error: message }, 'job failed, retrying');
      } else {
        await this.#finish(job, 'FAILED', message);
        this.#failed += 1;
        this.#log.error({ job_id: job.id, type: job.type, error: message }, 'job failed permanently');
      }
    }
  }

  async #finish(job: JobRow, status: 'DONE' | 'FAILED', error?: string): Promise<void> {
    await this.#db.query(
      `UPDATE jobs SET status=$2, finished_at=$3, locked_by=NULL, locked_at=NULL, last_error=COALESCE($4, last_error) WHERE id=$1`,
      [job.id, status, Date.now(), error ?? null],
    );
  }

  async #withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`job timed out after ${ms}ms`)), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Requeue jobs whose worker died mid-flight. */
  async reclaimStuck(olderThanMs = 60_000): Promise<number> {
    const threshold = Date.now() - olderThanMs;
    const { rowCount } = await this.#db.query(
      `UPDATE jobs SET status='PENDING', locked_by=NULL, locked_at=NULL
        WHERE status='RUNNING' AND locked_at < $1`,
      [threshold],
    );
    return rowCount;
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.#log.info({ concurrency: this.#options.concurrency, worker: this.#options.workerId }, 'job queue started');
    await this.#tick();
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    // give in-flight jobs a brief moment to finish
    const deadline = Date.now() + 5_000;
    while (this.#active > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async #tick(): Promise<void> {
    if (!this.#running) return;
    let claimed = 0;
    const slots = this.#options.concurrency - this.#active;
    for (let i = 0; i < slots; i += 1) {
      let job: JobRow | null = null;
      try {
        job = await this.claim();
      } catch (error) {
        this.#log.error({ error: error instanceof Error ? error.message : String(error) }, 'job claim failed');
        break;
      }
      if (!job) break;
      claimed += 1;
      this.#active += 1;
      void this.#execute(job).finally(() => {
        this.#active -= 1;
      });
    }
    if (!this.#running) return;
    const delay = claimed > 0 ? 5 : this.#options.pollMs;
    this.#timer = setTimeout(() => {
      void this.#tick();
    }, delay);
    this.#timer.unref?.();
  }

  stats(): Record<string, number> {
    return {
      active: this.#active,
      claimed: this.#claimed,
      completed: this.#completed,
      failed: this.#failed,
      concurrency: this.#options.concurrency,
    };
  }
}
