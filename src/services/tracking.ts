/**
 * Live tracking gateway (SSE) + snapshot builder.
 *
 * Wire protocol (documented in README):
 *   event: snapshot        – full state on connect
 *   event: status          – order status changed
 *   event: rider_location  – rider ping (lat/lng/bearing + recomputed ETA)
 *   event: eta             – ETA refresh every 5 s even without pings
 *   event: dispatch        – offer created / expired / rider assigned
 *   event: payment_succeeded
 *   comment ": keepalive"  – every 15 s so proxies don't drop the stream
 */
import type { FastifyReply } from 'fastify';
import { orderChannel, type BusEvent, type EventBus } from './events.js';
import { computeEta } from '../domain/eta.js';
import { q1, type Db } from '../db/index.js';
import type { Config } from '../config.js';
import type { OrderService } from './orders.js';
import type { OrderRow, RestaurantRow, RiderRow } from '../domain/types.js';

interface Logger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
}

export class TrackingService {
  readonly #db: Db;
  readonly #config: Config;
  readonly #bus: EventBus;
  readonly #orders: OrderService;
  readonly #log: Logger;
  #streams = 0;

  constructor(deps: { db: Db; config: Config; bus: EventBus; orders: OrderService; log: Logger }) {
    this.#db = deps.db;
    this.#config = deps.config;
    this.#bus = deps.bus;
    this.#orders = deps.orders;
    this.#log = deps.log;
  }

  get activeStreams(): number {
    return this.#streams;
  }

  async snapshot(orderId: string): Promise<Record<string, unknown>> {
    const order = await this.#orders.getById(orderId);
    const restaurant = await q1<RestaurantRow>(this.#db, 'SELECT * FROM restaurants WHERE id = $1', [
      order.restaurant_id,
    ]);
    const rider = order.rider_id
      ? await q1<RiderRow>(this.#db, 'SELECT * FROM riders WHERE id = $1', [order.rider_id])
      : null;
    const now = Date.now();
    const eta = computeEta({ order, restaurant, rider, now });
    const presented = await this.#orders.present(order);
    const timeline = await this.#orders.timeline(orderId, 50);
    const offers = await q1<{ count: number; last_offer_at: number | null }>(
      this.#db,
      `SELECT COUNT(*)::int AS count, MAX(created_at) AS last_offer_at FROM offers WHERE order_id = $1`,
      [orderId],
    );
    return {
      event: 'snapshot',
      server_time: new Date(now).toISOString(),
      order: presented,
      eta,
      rider: rider
        ? {
            id: rider.id,
            name: rider.name,
            status: rider.status,
            lat: rider.lat,
            lng: rider.lng,
            capacity: rider.capacity,
            last_seen_at: rider.last_seen_at ? new Date(rider.last_seen_at).toISOString() : null,
            silent_for_seconds: rider.last_seen_at
              ? Math.round((now - rider.last_seen_at) / 1000)
              : null,
          }
        : null,
      dispatch: {
        attempts: order.dispatch_attempts,
        offers_sent: offers?.count ?? 0,
        last_offer_at: offers?.last_offer_at ? new Date(offers.last_offer_at).toISOString() : null,
      },
      timeline,
      channels: {
        sse: `/api/orders/${orderId}/track`,
        websocket: '/ws',
      },
    };
  }

  /** Attaches an SSE stream to the reply. The route must not return a body. */
  async attach(reply: FastifyReply, orderId: string): Promise<void> {
    const res = reply.raw;
    reply.hijack();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('retry: 3000\n\n');
    this.#streams += 1;

    let closed = false;
    let chain: Promise<void> = Promise.resolve();

    const write = (event: string, data: unknown): void => {
      if (closed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        cleanup();
      }
    };

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      this.#streams = Math.max(0, this.#streams - 1);
      clearInterval(ticker);
      clearInterval(heartbeat);
      unsubscribe();
      try {
        res.end();
      } catch {
        // already gone
      }
    };

    const unsubscribe = this.#bus.subscribe(orderChannel(orderId), (event: BusEvent) => {
      chain = chain
        .then(() => this.#handleBusEvent(orderId, event, write))
        .catch((error: unknown) => {
          this.#log.warn({ error: error instanceof Error ? error.message : String(error) }, 'tracking event failed');
        });
    });

    const ticker = setInterval(() => {
      chain = chain
        .then(async () => {
          const snap = await this.snapshot(orderId);
          write('eta', { eta: snap.eta, rider: snap.rider, dispatch: snap.dispatch });
        })
        .catch(() => undefined);
    }, 5_000);
    ticker.unref?.();

    const heartbeat = setInterval(() => {
      if (!closed) res.write(': keepalive\n\n');
    }, 15_000);
    heartbeat.unref?.();

    res.on('close', cleanup);
    res.on('error', cleanup);

    try {
      const snap = await this.snapshot(orderId);
      write('snapshot', snap);
    } catch (error) {
      write('error', { message: error instanceof Error ? error.message : 'failed to build snapshot' });
      cleanup();
    }
  }

  async #handleBusEvent(orderId: string, event: BusEvent, write: (event: string, data: unknown) => void): Promise<void> {
    switch (event.type) {
      case 'status': {
        const order = await this.#orders.getById(orderId);
        const presented = await this.#orders.present(order);
        write('status', {
          status: order.status,
          previous_status: (event.data as { from_status?: string }).from_status ?? null,
          order: presented,
          eta: presented.eta,
          at: event.at,
        });
        return;
      }
      case 'rider_location': {
        const data = event.data as { lat: number; lng: number; speed_mps?: number; bearing?: number; at: string };
        const order = await this.#orders.getById(orderId);
        const restaurant = await q1<RestaurantRow>(this.#db, 'SELECT * FROM restaurants WHERE id = $1', [
          order.restaurant_id,
        ]);
        const rider = order.rider_id
          ? await q1<RiderRow>(this.#db, 'SELECT * FROM riders WHERE id = $1', [order.rider_id])
          : null;
        // recompute ETA from the freshest position rather than the DB row
        const eta = computeEta({
          order,
          restaurant,
          rider: rider ? { ...rider, lat: data.lat, lng: data.lng } : null,
          now: Date.now(),
        });
        write('rider_location', {
          rider_id: rider?.id ?? null,
          lat: data.lat,
          lng: data.lng,
          bearing: data.bearing ?? null,
          speed_mps: data.speed_mps ?? null,
          at: data.at,
          eta,
        });
        write('eta', { eta });
        return;
      }
      case 'payment_succeeded':
        write('payment_succeeded', event.data);
        return;
      case 'OFFER_CREATED':
      case 'OFFER_EXPIRED':
      case 'rider_assigned':
      case 'rider_unassigned':
      case 'dispatch_waiting':
      case 'batch_assigned':
        write('dispatch', { type: event.type, ...(event.data as Record<string, unknown>), at: event.at });
        return;
      case 'ORDER_CREATED':
        write('created', { order_id: orderId, at: event.at });
        return;
      default:
        return;
    }
  }
}

export function orderSnapshotKeys(order: OrderRow): string[] {
  return Object.keys(order);
}
