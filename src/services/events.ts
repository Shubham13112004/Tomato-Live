/**
 * In-process pub/sub.
 *
 * SSE subscribers and the WebSocket gateway attach here. Channels:
 *   order:<orderId>  – status changes, rider location, ETA updates
 *   rider:<riderId>  – new/expired offers, assignment changes
 *   ops              – dispatch metrics (admin dashboard)
 *
 * A single Node process fans out to every subscriber; for multiple instances a
 * Redis pub/sub bridge would slot in behind this same interface (see
 * ARCHITECTURE.md → "Scaling out").
 */
import { EventEmitter } from 'node:events';
import { newId } from '../lib/ids.js';
import type { Queryable } from '../db/index.js';

export interface BusEvent<T = unknown> {
  type: string;
  order_id?: string;
  rider_id?: string;
  data: T;
  at: string;
}

export class EventBus {
  readonly #emitter = new EventEmitter();
  #published = 0;

  constructor() {
    this.#emitter.setMaxListeners(0);
  }

  publish<T>(channel: string, type: string, data: T, meta: { orderId?: string; riderId?: string } = {}): BusEvent<T> {
    const event: BusEvent<T> = {
      type,
      data,
      at: new Date().toISOString(),
      ...(meta.orderId ? { order_id: meta.orderId } : {}),
      ...(meta.riderId ? { rider_id: meta.riderId } : {}),
    };
    this.#published += 1;
    this.#emitter.emit(channel, event);
    return event;
  }

  subscribe(channel: string, handler: (event: BusEvent) => void): () => void {
    this.#emitter.on(channel, handler);
    return () => this.#emitter.off(channel, handler);
  }

  listenerCount(channel: string): number {
    return this.#emitter.listenerCount(channel);
  }

  get published(): number {
    return this.#published;
  }
}

export const orderChannel = (orderId: string) => `order:${orderId}`;
export const riderChannel = (riderId: string) => `rider:${riderId}`;

export interface OrderEventInput {
  orderId: string;
  type: string;
  fromStatus?: string | null;
  toStatus?: string | null;
  actorId?: string | null;
  actorRole?: string | null;
  payload?: Record<string, unknown> | null;
}

/** Append an immutable order timeline row (no fan-out – safe inside a transaction). */
export async function insertOrderEvent(db: Queryable, input: OrderEventInput): Promise<void> {
  await db.query(
    `INSERT INTO order_events (id, order_id, type, from_status, to_status, actor_id, actor_role, payload, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      newId('evt'),
      input.orderId,
      input.type,
      input.fromStatus ?? null,
      input.toStatus ?? null,
      input.actorId ?? null,
      input.actorRole ?? null,
      input.payload ? JSON.stringify(input.payload) : null,
      Date.now(),
    ],
  );
}

/** Fan an order event out to SSE/WS subscribers (call after commit). */
export function publishOrderEvent(bus: EventBus, input: OrderEventInput): void {
  bus.publish(
    orderChannel(input.orderId),
    input.type,
    {
      from_status: input.fromStatus ?? null,
      to_status: input.toStatus ?? null,
      actor_role: input.actorRole ?? null,
      ...(input.payload ?? {}),
    },
    { orderId: input.orderId },
  );
}

/** Append an immutable order timeline row and fan it out to subscribers. */
export async function recordOrderEvent(
  db: Queryable,
  bus: EventBus,
  input: OrderEventInput,
): Promise<void> {
  await insertOrderEvent(db, input);
  publishOrderEvent(bus, input);
}
