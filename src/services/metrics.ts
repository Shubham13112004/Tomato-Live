/**
 * Ops metrics: live counters + SQL aggregates used by the admin dashboard and
 * by the "how is dispatch doing?" question in the walkthrough.
 */
import { q1, type Db } from '../db/index.js';
import type { Config } from '../config.js';
import type { EventBus } from './events.js';
import type { JobQueue } from '../workers/queue.js';
import type { DispatchService } from './dispatch.js';
import type { PaymentService } from './payments.js';
import type { TrackingService } from './tracking.js';
import type { LocationService } from './locations.js';
import type { RateLimiter } from './rateLimit.js';

interface Deps {
  db: Db;
  config: Config;
  bus: EventBus;
  queue: JobQueue;
  dispatch: DispatchService;
  payments: PaymentService;
  tracking: TrackingService;
  locations: LocationService;
  rateLimiter: RateLimiter;
  startedAt: number;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[index]);
}

export class MetricsService {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  async overview(): Promise<Record<string, unknown>> {
    const { db } = this.#deps;
    const now = Date.now();

    const statusRows = await db.query<{ status: string; count: number }>(
      'SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status',
    );
    const ordersByStatus: Record<string, number> = {};
    for (const row of statusRows.rows) ordersByStatus[row.status] = row.count;

    const riderRows = await db.query<{ status: string; count: number }>(
      'SELECT status, COUNT(*)::int AS count FROM riders GROUP BY status',
    );
    const ridersByStatus: Record<string, number> = {};
    for (const row of riderRows.rows) ridersByStatus[row.status] = row.count;

    const liveOffers = await q1<{ count: number }>(
      db,
      `SELECT COUNT(*)::int AS count FROM offers WHERE status = 'OFFERED' AND expires_at > $1`,
      [now],
    );
    const offersToday = await q1<{ count: number }>(
      db,
      'SELECT COUNT(*)::int AS count FROM offers',
    );
    const jobsRow = await db.query<{ status: string; count: number }>(
      'SELECT status, COUNT(*)::int AS count FROM jobs GROUP BY status',
    );
    const jobs: Record<string, number> = {};
    for (const row of jobsRow.rows) jobs[row.status] = row.count;

    const assigned = await db.query<{ ready_at: number | null; assigned_at: number | null; created_at: number }>(
      `SELECT ready_at, assigned_at, created_at FROM orders
        WHERE assigned_at IS NOT NULL AND ready_at IS NOT NULL
        ORDER BY created_at DESC LIMIT 500`,
    );
    const assignLatency = assigned.rows
      .map((row) => Number(row.assigned_at) - Number(row.ready_at))
      .filter((value) => Number.isFinite(value) && value >= 0);

    const delivered = await db.query<{ created_at: number; delivered_at: number }>(
      `SELECT created_at, delivered_at FROM orders
        WHERE delivered_at IS NOT NULL ORDER BY created_at DESC LIMIT 500`,
    );
    const deliveryTime = delivered.rows.map((row) => Number(row.delivered_at) - Number(row.created_at));

    const unassignedReady = await q1<{ count: number }>(
      db,
      `SELECT COUNT(*)::int AS count FROM orders WHERE status = 'READY' AND rider_id IS NULL`,
    );

    const surge = await this.#deps.dispatch.computeSurge();

    return {
      uptime_seconds: Math.round((now - this.#deps.startedAt) / 1000),
      environment: {
        node_env: this.#deps.config.env,
        eval_mode: this.#deps.config.evalMode,
        payment_gate: this.#deps.config.paymentGate,
        offer_ttl_seconds: this.#deps.config.offerTtlSeconds,
        rider_silence_seconds: this.#deps.config.riderSilenceSeconds,
        database: db.info(),
      },
      orders: {
        by_status: ordersByStatus,
        total: Object.values(ordersByStatus).reduce((sum, value) => sum + value, 0),
        unassigned_ready: unassignedReady?.count ?? 0,
      },
      riders: {
        by_status: ridersByStatus,
        online: (ridersByStatus.AVAILABLE ?? 0) + (ridersByStatus.BUSY ?? 0),
        offline: ridersByStatus.OFFLINE ?? 0,
      },
      dispatch: {
        live_offers: liveOffers?.count ?? 0,
        offers_total: offersToday?.count ?? 0,
        assignment_latency_ms: {
          p50: percentile(assignLatency, 50),
          p95: percentile(assignLatency, 95),
          samples: assignLatency.length,
        },
        surge,
        counters: this.#deps.dispatch.stats(),
      },
      delivery: {
        median_seconds: percentile(deliveryTime, 50),
        p95_seconds: percentile(deliveryTime, 95),
        samples: deliveryTime.length,
      },
      realtime: {
        sse_streams: this.#deps.tracking.activeStreams,
        bus_events_published: this.#deps.bus.published,
      },
      payments: this.#deps.payments.stats(),
      locations: this.#deps.locations.stats(),
      queue: { ...this.#deps.queue.stats(), jobs_by_status: jobs },
      rate_limit: this.#deps.rateLimiter.stats(),
    };
  }

  async dispatchSnapshot(): Promise<Record<string, unknown>> {
    const { db } = this.#deps;
    const ready = await db.query(
      `SELECT id, restaurant_id, dispatch_attempts, created_at, ready_at
         FROM orders WHERE status = 'READY' AND rider_id IS NULL ORDER BY created_at ASC LIMIT 25`,
    );
    const offers = await db.query(
      `SELECT offer_id, order_id, rider_id, expires_at FROM (
         SELECT id AS offer_id, order_id, rider_id, expires_at FROM offers
          WHERE status = 'OFFERED' ORDER BY created_at ASC LIMIT 50
       ) t`,
    );
    return {
      ready_without_rider: ready.rows,
      live_offers: offers.rows,
      surge: await this.#deps.dispatch.computeSurge(),
    };
  }
}
