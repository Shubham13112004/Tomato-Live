/**
 * Dispatch engine.
 *
 * Invariants (enforced structurally, not by hope):
 *
 *  1. ONE LIVE OFFER PER ORDER — partial unique index `offers_one_live_per_order`.
 *     Two dispatch workers cannot create two open offers for the same order.
 *
 *  2. ONE RIDER PER ORDER — `UPDATE orders SET rider_id = ... WHERE rider_id IS NULL`
 *     and the assignment happens inside a transaction that holds `FOR UPDATE` on
 *     the order row.
 *
 *  3. NEVER OVER CAPACITY — the accepting transaction locks the rider row
 *     (`SELECT ... FOR UPDATE`) and counts active orders before assigning, so
 *     concurrent accepts for the same rider serialise.
 *
 *  4. 30 s TO ACCEPT — every offer has `expires_at`; a delayed job expires it and
 *     re-offers to the next nearest rider. A late accept finds a non-OFFERED
 *     offer and gets 409 OFFER_EXPIRED (and never steals another rider's work).
 *
 *  5. NOBODY SILENT GETS WORK — a rider silent for RIDER_SILENCE_SECONDS is
 *     marked OFFLINE by the sweeper, their open offers are revoked and their
 *     un-picked-up orders go back into dispatch.
 */
import { conflict, forbidden, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { haversineMeters, jitterPoint } from '../lib/geo.js';
import { insertOrderEvent, publishOrderEvent, riderChannel } from './events.js';
import { q1, type Db } from '../db/index.js';
import type { Config } from '../config.js';
import type { EventBus } from './events.js';
import type { JobQueue } from '../workers/queue.js';
import type { LocationService } from './locations.js';
import type { ActingUser } from './orders.js';
import type { AuthContext, OfferRow, OrderRow, RestaurantRow, RiderRow } from '../domain/types.js';

interface Logger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
}

export type DispatchState =
  | 'offered'
  | 'offer_live'
  | 'assigned'
  | 'not_ready'
  | 'missing'
  | 'payment_pending'
  | 'no_candidates'
  | 'lost_race';

export interface DispatchOutcome {
  state: DispatchState;
  order_id: string;
  offer_id?: string;
  rider_id?: string;
  distance_m?: number;
  radius_m?: number;
  attempt?: number;
  surge_multiplier?: number;
  candidates?: number;
}

export interface OfferView {
  offer_id: string;
  order_id: string;
  expires_at: string;
  expires_in_seconds: number;
  distance_m: number | null;
  status: string;
  total: number | null;
  restaurant_id: string | null;
  order_status: string | null;
}

interface Deps {
  db: Db;
  config: Config;
  bus: EventBus;
  queue: JobQueue;
  locations: LocationService;
  log: Logger;
}

const ACTIVE_ORDER_SQL = `status IN ('READY','PICKED_UP')`;

export class DispatchService {
  readonly #db: Db;
  readonly #config: Config;
  readonly #bus: EventBus;
  readonly #queue: JobQueue;
  readonly #locations: LocationService;
  readonly #log: Logger;
  #offersCreated = 0;
  #offersExpired = 0;

  constructor(deps: Deps) {
    this.#db = deps.db;
    this.#config = deps.config;
    this.#bus = deps.bus;
    this.#queue = deps.queue;
    this.#locations = deps.locations;
    this.#log = deps.log;
  }

  /** Registers the queue handlers owned by this service. */
  register(queue: JobQueue): void {
    queue.register('dispatch.order', async (payload) => {
      await this.dispatchOrder(String(payload.order_id));
    });
    queue.register('offer.expire', async (payload) => {
      await this.expireOffer(String(payload.offer_id), 'timeout');
    });
  }

  // -------------------------------------------------------------------------
  // Dispatch
  // -------------------------------------------------------------------------

  async dispatchOrder(orderId: string): Promise<DispatchOutcome> {
    const order = await q1<OrderRow>(this.#db, 'SELECT * FROM orders WHERE id = $1', [orderId]);
    if (!order) return { state: 'missing', order_id: orderId };
    if (order.status !== 'READY') return { state: 'not_ready', order_id: orderId, rider_id: order.rider_id ?? undefined };
    if (order.rider_id) return { state: 'assigned', order_id: orderId, rider_id: order.rider_id };

    if (
      this.#config.paymentGate === 'dispatch' &&
      order.payment_status !== 'PAID' &&
      order.eval_exempt === 0
    ) {
      return { state: 'payment_pending', order_id: orderId };
    }

    const live = await q1<{ id: string }>(
      this.#db,
      `SELECT id FROM offers WHERE order_id = $1 AND status = 'OFFERED'`,
      [orderId],
    );
    if (live) return { state: 'offer_live', order_id: orderId, offer_id: live.id };

    const restaurant = await q1<RestaurantRow>(this.#db, 'SELECT * FROM restaurants WHERE id = $1', [
      order.restaurant_id,
    ]);
    if (!restaurant) return { state: 'missing', order_id: orderId };

    const surge = await this.computeSurge();
    const attempt = order.dispatch_attempts;
    const baseRadius = Math.min(
      this.#config.dispatchMaxRadiusM,
      this.#config.dispatchRadiusM * (1 + 0.35 * Math.min(attempt, 6)),
    );
    const radius = Math.round(baseRadius * (this.#config.surgeEnabled ? Math.min(surge.multiplier, 1.8) : 1));

    // Riders already offered this order in the last 2 minutes are skipped so a
    // timeout walks down the list instead of hammering the same rider.
    const { rows: recent } = await this.#db.query<{ rider_id: string }>(
      `SELECT rider_id FROM offers WHERE order_id = $1 AND created_at > $2`,
      [orderId, Date.now() - 120_000],
    );
    const excluded = recent.map((row) => row.rider_id);

    // Prefer riders without a pending offer so one rider isn't flooded with
    // offers that all time out; fall back to everyone when nobody else is free.
    let candidates = await this.#locations.nearestRiders(restaurant, radius, {
      excludeRiderIds: excluded,
      excludeOffered: true,
    });
    if (candidates.length === 0) {
      candidates = await this.#locations.nearestRiders(restaurant, radius, { excludeRiderIds: excluded });
    }

    if (candidates.length === 0) {
      // Retry with a wider radius after a short pause. The sweeper is a second
      // safety net if this job is ever lost.
      await this.#queue.enqueue('dispatch.order', { order_id: orderId }, {
        runAt: Date.now() + this.#config.dispatchRetryMs,
        dedupeKey: `dispatch:${orderId}`,
      });
      if (attempt % 5 === 0) {
        publishOrderEvent(this.#bus, {
          orderId,
          type: 'dispatch_waiting',
          payload: { attempt, radius_m: radius, searched_cells: true },
        });
      }
      return { state: 'no_candidates', order_id: orderId, radius_m: radius, attempt, surge_multiplier: surge.multiplier };
    }

    const pick = candidates[0];
    const expiresAt = Date.now() + this.#config.offerTtlSeconds * 1000;
    const offerId = newId('off');

    const claim = await this.#db.tx(async (tx) => {
      const locked = await q1<OrderRow>(tx, 'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!locked || locked.status !== 'READY' || locked.rider_id) return { ok: false as const, reason: 'lost_race' as DispatchState };
      const existing = await q1<{ id: string }>(
        tx,
        `SELECT id FROM offers WHERE order_id = $1 AND status = 'OFFERED'`,
        [orderId],
      );
      if (existing) return { ok: false as const, reason: 'offer_live' as DispatchState, offer_id: existing.id };

      const inserted = await tx.query(
        `INSERT INTO offers (id, order_id, rider_id, status, distance_m, attempt, expires_at, created_at)
         VALUES ($1,$2,$3,'OFFERED',$4,$5,$6,$7)
         ON CONFLICT DO NOTHING`,
        [offerId, orderId, pick.rider.id, pick.distance_m, attempt + 1, expiresAt, Date.now()],
      );
      if (inserted.rowCount === 0) {
        return { ok: false as const, reason: 'offer_live' as DispatchState };
      }

      await tx.query(
        `UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, surge_multiplier = $2, updated_at = $3
          WHERE id = $1`,
        [orderId, surge.multiplier, Date.now()],
      );

      await insertOrderEvent(tx, {
        orderId,
        type: 'OFFER_CREATED',
        actorRole: 'system',
        payload: {
          offer_id: offerId,
          rider_id: pick.rider.id,
          distance_m: pick.distance_m,
          expires_at: new Date(expiresAt).toISOString(),
          attempt: attempt + 1,
          surge_multiplier: surge.multiplier,
          radius_m: radius,
        },
      });

      return { ok: true as const, offerId };
    });

    if (!claim.ok) {
      return {
        state: claim.reason,
        order_id: orderId,
        offer_id: 'offer_id' in claim ? claim.offer_id : undefined,
        attempt,
      };
    }

    this.#offersCreated += 1;

    // Expiry is a delayed job, so the 30 s clock does not depend on a sweeper
    // tick lining up with it.
    await this.#queue.enqueue('offer.expire', { offer_id: offerId, order_id: orderId }, {
      runAt: expiresAt + 250,
      maxAttempts: 3,
    });

    this.#bus.publish(
      riderChannel(pick.rider.id),
      'offer.created',
      {
        offer_id: offerId,
        order_id: orderId,
        expires_at: new Date(expiresAt).toISOString(),
        expires_in_seconds: this.#config.offerTtlSeconds,
        distance_m: pick.distance_m,
        restaurant: { id: restaurant.id, name: restaurant.name, lat: restaurant.lat, lng: restaurant.lng },
        delivery: { lat: order.delivery_lat, lng: order.delivery_lng },
        total: order.total,
      },
      { orderId, riderId: pick.rider.id },
    );
    publishOrderEvent(this.#bus, {
      orderId,
      type: 'OFFER_CREATED',
      actorRole: 'system',
      payload: {
        offer_id: offerId,
        rider_id: pick.rider.id,
        distance_m: pick.distance_m,
        expires_at: new Date(expiresAt).toISOString(),
      },
    });

    this.#log.debug(
      { order_id: orderId, offer_id: offerId, rider_id: pick.rider.id, distance_m: pick.distance_m, radius_m: radius },
      'offer created',
    );

    return {
      state: 'offered',
      order_id: orderId,
      offer_id: offerId,
      rider_id: pick.rider.id,
      distance_m: pick.distance_m,
      radius_m: radius,
      attempt: attempt + 1,
      surge_multiplier: surge.multiplier,
      candidates: candidates.length,
    };
  }

  // -------------------------------------------------------------------------
  // Offers
  // -------------------------------------------------------------------------

  async listOffers(riderId: string): Promise<{ offers: OfferView[]; count: number }> {
    const now = Date.now();
    const { rows } = await this.#db.query<OfferRow & {
      total: number;
      restaurant_id: string;
      order_status: string;
    }>(
      `SELECT f.*, o.total, o.restaurant_id, o.status AS order_status
         FROM offers f JOIN orders o ON o.id = f.order_id
        WHERE f.rider_id = $1 AND f.status = 'OFFERED' AND f.expires_at > $2
        ORDER BY f.created_at ASC`,
      [riderId, now],
    );
    return {
      offers: rows.map((row) => ({
        offer_id: row.id,
        order_id: row.order_id,
        expires_at: new Date(row.expires_at).toISOString(),
        expires_in_seconds: Math.max(0, Math.round((row.expires_at - now) / 1000)),
        distance_m: row.distance_m,
        status: row.status,
        total: row.total ? Number(row.total) : null,
        restaurant_id: row.restaurant_id ?? null,
        order_status: row.order_status ?? null,
      })),
      count: rows.length,
    };
  }

  /** Expire an open offer and hand the order to the next rider. */
  async expireOffer(offerId: string, reason: string): Promise<boolean> {
    const now = Date.now();
    const { rows } = await this.#db.query<OfferRow>(
      `UPDATE offers SET status = 'EXPIRED', responded_at = $2, reason = $3
        WHERE id = $1 AND status = 'OFFERED' AND expires_at <= $2
        RETURNING *`,
      [offerId, now, reason],
    );
    const offer = rows[0];
    if (!offer) return false;
    this.#offersExpired += 1;
    await insertOrderEvent(this.#db, {
      orderId: offer.order_id,
      type: 'OFFER_EXPIRED',
      actorRole: 'system',
      payload: { offer_id: offer.id, rider_id: offer.rider_id, reason },
    });
    publishOrderEvent(this.#bus, {
      orderId: offer.order_id,
      type: 'OFFER_EXPIRED',
      payload: { offer_id: offer.id, rider_id: offer.rider_id, reason },
    });
    this.#bus.publish(
      riderChannel(offer.rider_id),
      'offer.expired',
      { offer_id: offer.id, order_id: offer.order_id, reason },
      { orderId: offer.order_id, riderId: offer.rider_id },
    );
    await this.#queue.enqueue('dispatch.order', { order_id: offer.order_id }, {
      runAt: now,
      dedupeKey: `dispatch:${offer.order_id}`,
    });
    return true;
  }

  async declineOffer(riderId: string, offerId: string, reason = 'declined'): Promise<void> {
    const offer = await q1<OfferRow>(this.#db, 'SELECT * FROM offers WHERE id = $1', [offerId]);
    if (!offer) throw notFound('Offer not found', 'OFFER_NOT_FOUND');
    if (offer.rider_id !== riderId) throw forbidden('This offer belongs to another rider', 'OFFER_NOT_YOURS');
    if (offer.status !== 'OFFERED') {
      throw conflict('OFFER_NOT_OPEN', 'This offer is no longer open', { status: offer.status });
    }
    const { rowCount } = await this.#db.query(
      `UPDATE offers SET status = 'DECLINED', responded_at = $2, reason = $3
        WHERE id = $1 AND status = 'OFFERED'`,
      [offerId, Date.now(), reason],
    );
    if (rowCount !== 1) throw conflict('OFFER_NOT_OPEN', 'This offer is no longer open');
    this.#bus.publish(riderChannel(riderId), 'offer.declined', { offer_id: offerId, order_id: offer.order_id }, {
      orderId: offer.order_id,
      riderId,
    });
    await insertOrderEvent(this.#db, {
      orderId: offer.order_id,
      type: 'OFFER_DECLINED',
      actorRole: 'rider',
      actorId: null,
      payload: { offer_id: offerId, rider_id: riderId, reason },
    });
    await this.#queue.enqueue('dispatch.order', { order_id: offer.order_id }, {
      runAt: Date.now(),
      dedupeKey: `dispatch:${offer.order_id}`,
    });
  }

  /**
   * Accept an offer. Everything that decides "can this rider take this order"
   * happens inside one transaction with row locks — this is the method that
   * makes double assignment and capacity overrun impossible under load.
   */
  async acceptOffer(
    riderId: string,
    offerId: string,
    actor: ActingUser,
  ): Promise<{
    order: OrderRow;
    rider: RiderRow;
    duplicate: boolean;
    batched_order_ids: string[];
    batch_id: string | null;
  }> {
    const now = Date.now();
    const initial = await q1<OfferRow>(this.#db, 'SELECT * FROM offers WHERE id = $1', [offerId]);
    if (!initial) throw notFound('Offer not found', 'OFFER_NOT_FOUND');
    if (initial.rider_id !== riderId) throw forbidden('This offer belongs to another rider', 'OFFER_NOT_YOURS');

    if (initial.status === 'ACCEPTED') {
      const order = await q1<OrderRow>(this.#db, 'SELECT * FROM orders WHERE id = $1', [initial.order_id]);
      const rider = await q1<RiderRow>(this.#db, 'SELECT * FROM riders WHERE id = $1', [riderId]);
      if (!order || !rider) throw notFound('Order not found', 'ORDER_NOT_FOUND');
      const batchId = order.batch_id;
      const batched = batchId
        ? (
            await this.#db.query<{ id: string }>(
              `SELECT id FROM orders WHERE batch_id = $1 AND id <> $2`,
              [batchId, order.id],
            )
          ).rows.map((row) => row.id)
        : [];
      return { order, rider, duplicate: true, batched_order_ids: batched, batch_id: batchId };
    }
    if (initial.status !== 'OFFERED') {
      throw conflict('OFFER_EXPIRED', 'This offer is no longer open', {
        status: initial.status,
        order_id: initial.order_id,
        offer_id: initial.id,
      });
    }
    if (initial.expires_at <= now) {
      await this.expireOffer(offerId, 'accepted_after_timeout');
      throw conflict('OFFER_EXPIRED', 'Offer expired before it was accepted', {
        expired_at: new Date(initial.expires_at).toISOString(),
        order_id: initial.order_id,
        offer_id: initial.id,
        hint: 'the order has been re-offered to the next rider',
      });
    }

    const result = await this.#db.tx(async (tx) => {
      const offer = await q1<OfferRow>(tx, 'SELECT * FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
      if (!offer) throw notFound('Offer not found', 'OFFER_NOT_FOUND');
      if (offer.status !== 'OFFERED') {
        return { outcome: 'not_open' as const, status: offer.status };
      }
      if (offer.expires_at <= Date.now()) {
        return { outcome: 'expired_now' as const };
      }

      const order = await q1<OrderRow>(tx, 'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [offer.order_id]);
      if (!order) throw notFound('Order not found', 'ORDER_NOT_FOUND');
      if (order.status === 'CANCELLED' || order.status === 'DELIVERED') {
        return { outcome: 'order_closed' as const, status: order.status };
      }
      if (order.status !== 'READY') {
        return { outcome: 'order_not_ready' as const, status: order.status };
      }
      if (order.rider_id) {
        return { outcome: 'already_assigned' as const, rider_id: order.rider_id };
      }

      const rider = await q1<RiderRow>(tx, 'SELECT * FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
      if (!rider) throw notFound('Rider not found', 'RIDER_NOT_FOUND');
      if (rider.last_seen_at === null || rider.last_seen_at < Date.now() - this.#locations.silenceMs) {
        return { outcome: 'rider_offline' as const };
      }

      const active = await q1<{ count: number }>(
        tx,
        `SELECT COUNT(*)::int AS count FROM orders WHERE rider_id = $1 AND ${ACTIVE_ORDER_SQL}`,
        [riderId],
      );
      const activeCount = active?.count ?? 0;
      if (activeCount >= rider.capacity) {
        return { outcome: 'at_capacity' as const, active: activeCount, capacity: rider.capacity };
      }

      const assigned = await tx.query<OrderRow>(
        `UPDATE orders
            SET rider_id = $2, assigned_at = $3, updated_at = $3, version = version + 1
          WHERE id = $1 AND rider_id IS NULL
          RETURNING *`,
        [order.id, riderId, Date.now()],
      );
      if (assigned.rowCount !== 1) return { outcome: 'already_assigned' as const, rider_id: 'race' };
      const assignedOrder = assigned.rows[0];

      await tx.query(
        `UPDATE offers SET status = 'ACCEPTED', responded_at = $2 WHERE id = $1 AND status = 'OFFERED'`,
        [offerId, Date.now()],
      );
      // any other open offer for this order is void
      await tx.query(
        `UPDATE offers SET status = 'REVOKED', responded_at = $2, reason = 'order_assigned'
          WHERE order_id = $1 AND status = 'OFFERED' AND id <> $3`,
        [order.id, Date.now(), offerId],
      );

      await insertOrderEvent(tx, {
        orderId: order.id,
        type: 'RIDER_ASSIGNED',
        actorId: actor.actorId,
        actorRole: 'rider',
        payload: {
          rider_id: rider.id,
          offer_id: offerId,
          distance_m: offer.distance_m,
          active_orders_before: activeCount,
        },
      });

      // ---- Bonus: opportunistic batching of a second order on the route ----
      let batchId: string | null = null;
      const batched: string[] = [];
      let capacityUsed = activeCount + 1;
      if (this.#config.batchEnabled && capacityUsed < rider.capacity) {
        const { rows: neighbours } = await tx.query<OrderRow>(
          `SELECT * FROM orders o
            WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.id <> $1
              AND o.restaurant_id = $2
            ORDER BY o.created_at ASC
            LIMIT 5`,
          [order.id, order.restaurant_id],
        );
        for (const neighbour of neighbours) {
          if (capacityUsed >= rider.capacity) break;
          const dropDistance = haversineMeters(
            { lat: order.delivery_lat, lng: order.delivery_lng },
            { lat: neighbour.delivery_lat, lng: neighbour.delivery_lng },
          );
          if (dropDistance > this.#config.batchRadiusM) continue;
          const batch: string = batchId ?? newId('btc');
          const claimed = await tx.query<OrderRow>(
            `UPDATE orders SET rider_id = $2, assigned_at = $3, updated_at = $3, batch_id = $4, version = version + 1
              WHERE id = $1 AND rider_id IS NULL RETURNING *`,
            [neighbour.id, riderId, Date.now(), batch],
          );
          if (claimed.rowCount !== 1) continue;
          batchId = batch;
          batched.push(neighbour.id);
          capacityUsed += 1;
          await tx.query(
            `UPDATE offers SET status = 'REVOKED', responded_at = $2, reason = 'batched'
              WHERE order_id = $1 AND status = 'OFFERED'`,
            [neighbour.id, Date.now()],
          );
          await insertOrderEvent(tx, {
            orderId: neighbour.id,
            type: 'BATCH_ATTACHED',
            actorRole: 'system',
            payload: { batch_id: batch, with_order_id: order.id, rider_id: riderId, drop_distance_m: Math.round(dropDistance) },
          });
        }
        if (batchId) {
          await tx.query(`UPDATE orders SET batch_id = $2 WHERE id = $1`, [order.id, batchId]);
          assignedOrder.batch_id = batchId;
        }
      }

      const riderStatus = capacityUsed >= rider.capacity ? 'BUSY' : 'AVAILABLE';
      await tx.query(`UPDATE riders SET status = $2 WHERE id = $1`, [riderId, riderStatus]);

      // If the rider is now full, their other open offers are pointless.
      if (capacityUsed >= rider.capacity) {
        await tx.query(
          `UPDATE offers SET status = 'REVOKED', responded_at = $2, reason = 'rider_at_capacity'
            WHERE rider_id = $1 AND status = 'OFFERED'`,
          [riderId, Date.now()],
        );
      }

      return {
        outcome: 'accepted' as const,
        order: assignedOrder,
        rider: { ...rider, status: riderStatus as RiderRow['status'] },
        batched,
        batchId,
      };
    });

    switch (result.outcome) {
      case 'not_open':
        throw conflict('OFFER_EXPIRED', 'This offer is no longer open', { status: result.status, offer_id: offerId });
      case 'expired_now':
        await this.expireOffer(offerId, 'accepted_after_timeout');
        throw conflict('OFFER_EXPIRED', 'Offer expired before it was accepted', { offer_id: offerId });
      case 'order_closed':
        throw conflict('ORDER_NOT_ASSIGNABLE', `Order is already ${result.status}`, { status: result.status });
      case 'order_not_ready':
        throw conflict('ORDER_NOT_READY', 'Order is not ready for pickup yet', { status: result.status });
      case 'already_assigned':
        throw conflict('ORDER_ALREADY_ASSIGNED', 'Another rider already took this order', {
          rider_id: result.rider_id,
          offer_id: offerId,
        });
      case 'rider_offline':
        throw conflict('RIDER_OFFLINE', 'You are marked offline – send a location ping and try again', {
          reason: 'rider_silent',
        });
      case 'at_capacity':
        throw conflict('RIDER_AT_CAPACITY', 'You are at capacity – finish a delivery first', {
          active_orders: result.active,
          capacity: result.capacity,
        });
      default:
        break;
    }

    // Fan out after commit ---------------------------------------------------
    const { order, rider, batched, batchId } = result;
    publishOrderEvent(this.#bus, {
      orderId: order.id,
      type: 'rider_assigned',
      payload: { rider_id: rider.id, rider_name: rider.name, eta: null, batch_id: batchId },
    });
    this.#bus.publish(
      riderChannel(rider.id),
      'offer.accepted',
      { offer_id: offerId, order_id: order.id, batched_order_ids: batched },
      { orderId: order.id, riderId: rider.id },
    );
    this.#bus.publish(riderChannel(rider.id), 'rider.status', { status: rider.status }, { riderId: rider.id });
    for (const batchedId of batched) {
      publishOrderEvent(this.#bus, {
        orderId: batchedId,
        type: 'batch_assigned',
        payload: { rider_id: rider.id, batch_id: batchId, with_order_id: order.id },
      });
    }

    this.#log.info(
      { order_id: order.id, rider_id: rider.id, offer_id: offerId, batched, batch_id: batchId },
      'offer accepted',
    );

    return { order, rider, duplicate: false, batched_order_ids: batched, batch_id: batchId };
  }

  // -------------------------------------------------------------------------
  // Sweeper / self-healing
  // -------------------------------------------------------------------------

  async revokeRiderWork(riderId: string): Promise<{ revokedOffers: number; unassigned: number }> {
    const now = Date.now();
    const { rows: offers } = await this.#db.query<OfferRow>(
      `UPDATE offers SET status = 'REVOKED', responded_at = $2, reason = 'rider_offline'
        WHERE rider_id = $1 AND status = 'OFFERED' RETURNING *`,
      [riderId, now],
    );
    for (const offer of offers) {
      this.#bus.publish(riderChannel(riderId), 'offer.revoked', { offer_id: offer.id, order_id: offer.order_id, reason: 'rider_offline' }, {
        orderId: offer.order_id,
        riderId,
      });
      await this.#queue.enqueue('dispatch.order', { order_id: offer.order_id }, {
        runAt: now,
        dedupeKey: `dispatch:${offer.order_id}`,
      });
    }

    const { rows: orders } = await this.#db.query<OrderRow>(
      `UPDATE orders SET rider_id = NULL, assigned_at = NULL, updated_at = $2, version = version + 1
        WHERE rider_id = $1 AND status = 'READY' RETURNING *`,
      [riderId, now],
    );
    for (const order of orders) {
      await insertOrderEvent(this.#db, {
        orderId: order.id,
        type: 'RIDER_UNASSIGNED',
        actorRole: 'system',
        payload: { rider_id: riderId, reason: 'rider_silent' },
      });
      publishOrderEvent(this.#bus, {
        orderId: order.id,
        type: 'rider_unassigned',
        payload: { rider_id: riderId, reason: 'rider_silent' },
      });
      await this.#queue.enqueue('dispatch.order', { order_id: order.id }, {
        runAt: now,
        dedupeKey: `dispatch:${order.id}`,
      });
    }
    return { revokedOffers: offers.length, unassigned: orders.length };
  }

  async sweep(): Promise<{
    offline: number;
    expired: number;
    redispatched: number;
    reclaimed: number;
    unassigned: number;
  }> {
    const offlineRiders = await this.#locations.markSilentRidersOffline();
    let unassigned = 0;
    let revoked = 0;
    for (const rider of offlineRiders) {
      const work = await this.revokeRiderWork(rider.id);
      unassigned += work.unassigned;
      revoked += work.revokedOffers;
    }

    const { rows: overdue } = await this.#db.query<{ id: string }>(
      `SELECT id FROM offers WHERE status = 'OFFERED' AND expires_at <= $1 LIMIT 200`,
      [Date.now()],
    );
    let expired = 0;
    for (const row of overdue) {
      if (await this.expireOffer(row.id, 'timeout')) expired += 1;
    }

    const { rows: pending } = await this.#db.query<{ id: string }>(
      `SELECT o.id FROM orders o
        WHERE o.status = 'READY' AND o.rider_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'OFFERED')
          AND o.dispatch_attempts < 500
        ORDER BY o.created_at ASC LIMIT 100`,
    );
    for (const row of pending) {
      await this.#queue.enqueue('dispatch.order', { order_id: row.id }, {
        runAt: Date.now(),
        dedupeKey: `dispatch:${row.id}`,
      });
    }

    const reclaimed = await this.#queue.reclaimStuck(60_000);
    return {
      offline: offlineRiders.length,
      expired,
      redispatched: pending.length,
      reclaimed,
      unassigned,
    };
  }

  // -------------------------------------------------------------------------
  // Surge
  // -------------------------------------------------------------------------

  async computeSurge(): Promise<{ multiplier: number; demand: number; supply: number }> {
    if (!this.#config.surgeEnabled) return { multiplier: 1, demand: 0, supply: 0 };
    const now = Date.now();
    const demandRow = await q1<{ count: number }>(
      this.#db,
      `SELECT COUNT(*)::int AS count FROM orders WHERE status = 'READY' AND rider_id IS NULL`,
    );
    const supplyRow = await q1<{ count: number }>(
      this.#db,
      `SELECT COUNT(*)::int AS count FROM riders WHERE status <> 'OFFLINE' AND last_seen_at >= $1`,
      [now - this.#locations.silenceMs],
    );
    const demand = demandRow?.count ?? 0;
    const supply = supplyRow?.count ?? 0;
    if (supply === 0) return { multiplier: 1.2, demand, supply };
    const pressure = demand / supply;
    const multiplier = Math.min(2.5, Math.max(1, 1 + (pressure - 0.5) * 0.5));
    return { multiplier: Math.round(multiplier * 100) / 100, demand, supply };
  }

  stats(): Record<string, number> {
    return { offers_created: this.#offersCreated, offers_expired: this.#offersExpired };
  }

  /** Used by the eval reset hook and tests. */
  async assignableOrders(limit = 10): Promise<OrderRow[]> {
    const { rows } = await this.#db.query<OrderRow>(
      `SELECT * FROM orders WHERE status = 'READY' AND rider_id IS NULL ORDER BY created_at ASC LIMIT $1`,
      [limit],
    );
    return rows;
  }
}

export function actorIsRider(actor: ActingUser | AuthContext): string | undefined {
  return actor.riderId;
}

/** Small helper used by the demo UI to place an order near a point. */
export function demoDropPoint(center: { lat: number; lng: number }): { lat: number; lng: number } {
  return jitterPoint(center, 1200);
}
