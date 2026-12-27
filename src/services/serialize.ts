/**
 * API serialisers. Row -> JSON in one place so REST, SSE and the WebSocket
 * gateway never drift apart.
 */
import type { EtaResult } from '../domain/eta.js';
import type { OrderEventRow, OrderItem, OrderRow, RestaurantRow, RiderRow } from '../domain/types.js';

const iso = (value: number | null | undefined): string | null =>
  value === null || value === undefined ? null : new Date(value).toISOString();

export function parseItems(raw: string): OrderItem[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as OrderItem[]) : [];
  } catch {
    return [];
  }
}

export interface OrderPresentation {
  order: OrderRow;
  restaurant?: RestaurantRow | null;
  rider?: RiderRow | null;
  eta?: EtaResult | null;
  live_offers?: number;
}

export function orderToApi({ order, restaurant, rider, eta, live_offers }: OrderPresentation) {
  const items = parseItems(order.items);
  return {
    id: order.id,
    status: order.status,
    total: Number(order.total),
    currency: order.currency,
    payment_status: order.payment_status,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    items,
    item_count: items.reduce((sum, item) => sum + (item.qty ?? 1), 0),
    delivery: {
      lat: order.delivery_lat,
      lng: order.delivery_lng,
      address: order.delivery_address,
    },
    created_at: iso(order.created_at),
    updated_at: iso(order.updated_at),
    timestamps: {
      created_at: iso(order.created_at),
      accepted_at: iso(order.accepted_at),
      ready_at: iso(order.ready_at),
      assigned_at: iso(order.assigned_at),
      picked_up_at: iso(order.picked_up_at),
      delivered_at: iso(order.delivered_at),
      cancelled_at: iso(order.cancelled_at),
      promised_at: iso(order.promised_at),
    },
    cancel_reason: order.cancel_reason,
    surge_multiplier: Number(order.surge_multiplier),
    dispatch_attempts: order.dispatch_attempts,
    batch_id: order.batch_id,
    live_offers: live_offers ?? 0,
    tracking_token: order.tracking_token,
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: restaurant.name,
          lat: restaurant.lat,
          lng: restaurant.lng,
          prep_seconds: restaurant.prep_seconds,
        }
      : null,
    rider: rider
      ? {
          id: rider.id,
          name: rider.name,
          status: rider.status,
          capacity: rider.capacity,
          lat: rider.lat,
          lng: rider.lng,
          last_seen_at: iso(rider.last_seen_at),
        }
      : null,
    eta: eta ?? null,
    links: {
      self: `/api/orders/${order.id}`,
      track: `/api/orders/${order.id}/track`,
    },
  };
}

export function riderToApi(rider: RiderRow, extra: Record<string, unknown> = {}) {
  return {
    id: rider.id,
    name: rider.name,
    status: rider.status,
    capacity: rider.capacity,
    vehicle: rider.vehicle,
    lat: rider.lat,
    lng: rider.lng,
    last_seen_at: iso(rider.last_seen_at),
    ...extra,
  };
}

export function eventToApi(event: OrderEventRow) {
  let payload: unknown = null;
  if (event.payload) {
    try {
      payload = JSON.parse(event.payload);
    } catch {
      payload = event.payload;
    }
  }
  return {
    id: event.id,
    type: event.type,
    from_status: event.from_status,
    to_status: event.to_status,
    actor_role: event.actor_role,
    payload,
    at: iso(event.created_at),
  };
}
