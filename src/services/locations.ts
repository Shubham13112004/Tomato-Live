/**
 * Rider location store.
 *
 * Write path (every 5 s per rider):
 *   1 UPSERT on `riders` (position + geohash cell + last_seen_at + status)
 *   1 throttled INSERT into `rider_tracks` (sampled every 30 s for analytics)
 *   → O(1) per ping, index-only. 100 riders @ 5 s = 20 writes/s.
 *
 * Read path (nearest rider):
 *   geohash cell `IN (...)` (index scan, ≤ 25 cells for a 12 km radius)
 *   → haversine refine + sort in memory (candidate set is tiny)
 *
 * Offline detection: a sweeper marks riders whose `last_seen_at` is older than
 * RIDER_SILENCE_SECONDS (default 60 s) as OFFLINE and hands them to dispatch so
 * their work is re-offered.
 */
import { GEO_PRECISION, coveringCells, geohashEncode, haversineMeters, type LatLng } from '../lib/geo.js';
import { notFound } from '../lib/errors.js';
import { recordOrderEvent } from './events.js';
import { orderChannel, riderChannel, type EventBus } from './events.js';
import { q1, type Db, type Queryable } from '../db/index.js';
import type { Config } from '../config.js';
import type { AuthContext, OrderRow, RiderRow } from '../domain/types.js';

export interface IngestInput {
  riderId: string;
  lat: number;
  lng: number;
  speed_mps?: number;
  bearing?: number;
  accuracy_m?: number;
  auth?: AuthContext;
}

export interface IngestResult {
  rider_id: string;
  lat: number;
  lng: number;
  geohash_cell: string;
  status: string;
  last_seen_at: string;
  active_orders: number;
}

export interface RiderCandidate {
  rider: RiderRow;
  distance_m: number;
  active_orders: number;
}

export class LocationService {
  readonly #db: Db;
  readonly #config: Config;
  readonly #bus: EventBus;
  readonly #lastTrackWrite = new Map<string, number>();
  #pings = 0;

  constructor(deps: { db: Db; config: Config; bus: EventBus }) {
    this.#db = deps.db;
    this.#config = deps.config;
    this.#bus = deps.bus;
  }

  get silenceMs(): number {
    return this.#config.riderSilenceSeconds * 1000;
  }

  async getRider(riderId: string): Promise<RiderRow | null> {
    return q1<RiderRow>(this.#db, 'SELECT * FROM riders WHERE id = $1', [riderId]);
  }

  async activeOrderCount(riderId: string, db: Queryable = this.#db): Promise<number> {
    const row = await q1<{ count: number }>(
      db,
      `SELECT COUNT(*)::int AS count FROM orders
        WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')`,
      [riderId],
    );
    return row?.count ?? 0;
  }

  /**
   * Store one ping. Returns the rider's resulting online status. A ping is also
   * a heartbeat: it flips an OFFLINE rider back to AVAILABLE/BUSY.
   */
  async ingest(input: IngestInput): Promise<IngestResult> {
    const rider = await this.getRider(input.riderId);
    if (!rider) throw notFound('Rider not found', 'RIDER_NOT_FOUND');

    const now = Date.now();
    const cell = geohashEncode({ lat: input.lat, lng: input.lng }, GEO_PRECISION);
    const active = await this.activeOrderCount(input.riderId);
    const status = active >= rider.capacity ? 'BUSY' : 'AVAILABLE';

    await this.#db.query(
      `UPDATE riders
          SET lat = $2, lng = $3, geo_cell = $4, last_seen_at = $5, status = $6
        WHERE id = $1`,
      [input.riderId, input.lat, input.lng, cell, now, status],
    );

    // sampled trajectory for analytics / ETA back-testing (not on the hot path)
    const lastTrack = this.#lastTrackWrite.get(input.riderId) ?? 0;
    if (now - lastTrack > 30_000) {
      this.#lastTrackWrite.set(input.riderId, now);
      await this.#db.query(
        `INSERT INTO rider_tracks (id, rider_id, lat, lng, recorded_at) VALUES ($1,$2,$3,$4,$5)`,
        [`trk_${input.riderId}_${now}`, input.riderId, input.lat, input.lng, now],
      ).catch(() => undefined);
    }

    this.#pings += 1;

    const payload = {
      lat: input.lat,
      lng: input.lng,
      speed_mps: input.speed_mps ?? null,
      bearing: input.bearing ?? null,
      accuracy_m: input.accuracy_m ?? null,
      status,
      active_orders: active,
      at: new Date(now).toISOString(),
    };
    this.#bus.publish(riderChannel(input.riderId), 'rider.location', payload, { riderId: input.riderId });

    // fan out to the customer(s) currently tracking this rider
    const { rows: activeOrders } = await this.#db.query<Pick<OrderRow, 'id'>>(
      `SELECT id FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')`,
      [input.riderId],
    );
    for (const order of activeOrders) {
      this.#bus.publish(orderChannel(order.id), 'rider_location', payload, {
        orderId: order.id,
        riderId: input.riderId,
      });
    }

    return {
      rider_id: input.riderId,
      lat: input.lat,
      lng: input.lng,
      geohash_cell: cell,
      status,
      last_seen_at: new Date(now).toISOString(),
      active_orders: active,
    };
  }

  /** Manual online/offline toggle (rider can go on break). */
  async setStatus(riderId: string, status: 'ONLINE' | 'OFFLINE'): Promise<RiderRow> {
    const rider = await this.getRider(riderId);
    if (!rider) throw notFound('Rider not found', 'RIDER_NOT_FOUND');
    const active = await this.activeOrderCount(riderId);
    const next =
      status === 'OFFLINE' ? 'OFFLINE' : active >= rider.capacity ? 'BUSY' : 'AVAILABLE';
    await this.#db.query(`UPDATE riders SET status = $2, last_seen_at = $3 WHERE id = $1`, [
      riderId,
      next,
      status === 'ONLINE' ? Date.now() : rider.last_seen_at,
    ]);
    this.#bus.publish(riderChannel(riderId), 'rider.status', { status: next }, { riderId });
    return { ...rider, status: next as RiderRow['status'] };
  }

  /**
   * Nearest online riders with spare capacity, sorted by distance.
   * `recentlyOffered` lets dispatch skip riders that just declined/timed out.
   */
  async nearestRiders(
    origin: LatLng,
    radiusM: number,
    opts: {
      excludeRiderIds?: string[];
      limit?: number;
      db?: Queryable;
      /** Skip riders that already hold a live offer (spreads offers instead of stacking them). */
      excludeOffered?: boolean;
    } = {},
  ): Promise<RiderCandidate[]> {
    const db = opts.db ?? this.#db;
    const now = Date.now();
    const cells = coveringCells(origin, radiusM);
    const firstCellParam = opts.excludeOffered ? 3 : 2;
    const placeholders = cells.map((_, i) => `$${i + firstCellParam}`).join(',');
    const offeredClause = opts.excludeOffered
      ? `AND NOT EXISTS (
           SELECT 1 FROM offers f
            WHERE f.rider_id = r.id AND f.status = 'OFFERED' AND f.expires_at > $2
         )`
      : '';
    const { rows } = await db.query<RiderRow & { active_orders: number }>(
      `SELECT r.*, (
          SELECT COUNT(*)::int FROM orders o
           WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')
        ) AS active_orders
         FROM riders r
        WHERE r.geo_cell IN (${placeholders})
          AND r.status <> 'OFFLINE'
          AND r.last_seen_at IS NOT NULL
          AND r.last_seen_at >= $1
          AND r.lat IS NOT NULL AND r.lng IS NOT NULL
          ${offeredClause}`,
      opts.excludeOffered
        ? [now - this.silenceMs, now, ...cells]
        : [now - this.silenceMs, ...cells],
    );

    const exclude = new Set(opts.excludeRiderIds ?? []);
    const candidates: RiderCandidate[] = [];
    for (const row of rows) {
      if (exclude.has(row.id)) continue;
      if (row.active_orders >= row.capacity) continue;
      const distance = haversineMeters(origin, { lat: row.lat as number, lng: row.lng as number });
      if (distance > radiusM) continue;
      candidates.push({ rider: row, distance_m: Math.round(distance), active_orders: row.active_orders });
    }
    candidates.sort((a, b) => a.distance_m - b.distance_m || a.active_orders - b.active_orders);
    return opts.limit ? candidates.slice(0, opts.limit) : candidates;
  }

  /** Riders silent longer than the threshold → OFFLINE. Returns the ones that flipped. */
  async markSilentRidersOffline(): Promise<RiderRow[]> {
    const threshold = Date.now() - this.silenceMs;
    const { rows } = await this.#db.query<RiderRow>(
      `UPDATE riders SET status = 'OFFLINE'
        WHERE status <> 'OFFLINE'
          AND (last_seen_at IS NULL OR last_seen_at < $1)
        RETURNING *`,
      [threshold],
    );
    for (const rider of rows) {
      this.#bus.publish(riderChannel(rider.id), 'rider.status', { status: 'OFFLINE', reason: 'silent' }, {
        riderId: rider.id,
      });
    }
    return rows;
  }

  /** Free riders whose assignment should be re-dispatched after going silent. */
  async orphanedAssignments(riderId: string): Promise<OrderRow[]> {
    const { rows } = await this.#db.query<OrderRow>(
      `SELECT * FROM orders
        WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')`,
      [riderId],
    );
    return rows;
  }

  async pruneTracks(olderThanMs = 3_600_000): Promise<number> {
    const { rowCount } = await this.#db.query(`DELETE FROM rider_tracks WHERE recorded_at < $1`, [
      Date.now() - olderThanMs,
    ]);
    return rowCount;
  }

  stats(): Record<string, number> {
    return { pings_ingested: this.#pings };
  }

  /** Used by dispatch after an order is assigned/delivered. */
  async publishAssignment(order: OrderRow, rider: RiderRow): Promise<void> {
    await recordOrderEvent(this.#db, this.#bus, {
      orderId: order.id,
      type: 'RIDER_ASSIGNED',
      payload: { rider_id: rider.id, rider_name: rider.name, capacity: rider.capacity },
      actorRole: 'system',
    });
  }
}
