/**
 * Delay-reason classification for ops and for the support agent.
 *
 * Pure rule engine over real order data (timeline, offers, pings). Every reason
 * carries the evidence that produced it, so ops can audit the call instead of
 * trusting a black box. An LLM may re-word the output but never invents it.
 */
import { haversineMeters, RIDER_SPEED_MPS, ROAD_FACTOR } from '../lib/geo.js';
import { travelSeconds } from './eta.js';
import { q1, type Db } from '../db/index.js';
import type { OfferRow, OrderEventRow, OrderRow, RestaurantRow } from './types.js';

export interface DelayReason {
  reason: string;
  label: string;
  confidence: number;
  evidence: Record<string, unknown>;
}

export interface DelayClassification {
  order_id: string;
  status: string;
  late: boolean;
  late_by_seconds: number;
  promised_at: string | null;
  projected_delivery_at: string | null;
  reasons: DelayReason[];
  signals: Record<string, unknown>;
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

export async function classifyOrderDelay(
  db: Db,
  orderId: string,
  now = Date.now(),
): Promise<DelayClassification | null> {
  const order = await q1<OrderRow>(db, 'SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!order) return null;
  const restaurant = await q1<RestaurantRow>(db, 'SELECT * FROM restaurants WHERE id = $1', [
    order.restaurant_id,
  ]);
  const { rows: events } = await db.query<OrderEventRow>(
    'SELECT * FROM order_events WHERE order_id = $1 ORDER BY created_at ASC',
    [orderId],
  );
  const { rows: offers } = await db.query<OfferRow>(
    'SELECT * FROM offers WHERE order_id = $1 ORDER BY created_at ASC',
    [orderId],
  );

  const reasons: DelayReason[] = [];
  const deliveredOrNow = order.delivered_at ?? now;
  const promisedAt = order.promised_at;
  const lateBySeconds = promisedAt ? Math.max(0, Math.round((deliveredOrNow - promisedAt) / 1000)) : 0;

  const acceptDelay = order.accepted_at ? order.accepted_at - order.created_at : null;
  const prepDelay = order.ready_at && order.accepted_at ? order.ready_at - order.accepted_at : null;
  const pickupDelay = order.picked_up_at && order.ready_at ? order.picked_up_at - order.ready_at : null;
  const transitDelay = order.delivered_at && order.picked_up_at ? order.delivered_at - order.picked_up_at : null;
  const waitingForRider = order.ready_at && !order.picked_up_at ? now - order.ready_at : null;

  const expiredOffers = offers.filter((offer) => offer.status === 'EXPIRED').length;
  const declinedOffers = offers.filter((offer) => offer.status === 'DECLINED').length;
  const unassignedEvents = events.filter((event) => event.type === 'RIDER_UNASSIGNED').length;

  const expectedTransit =
    restaurant && order.picked_up_at
      ? travelSeconds(haversineMeters(
          { lat: restaurant.lat, lng: restaurant.lng },
          { lat: order.delivery_lat, lng: order.delivery_lng },
        ))
      : null;

  if (order.payment_status === 'PENDING' && order.status === 'PLACED' && now - order.created_at > 120_000) {
    reasons.push({
      reason: 'PAYMENT_PENDING',
      label: 'Payment not completed',
      confidence: 0.9,
      evidence: { payment_status: order.payment_status, waiting_seconds: Math.round((now - order.created_at) / 1000) },
    });
  }

  if (acceptDelay !== null && acceptDelay > 120_000) {
    reasons.push({
      reason: 'RESTAURANT_SLOW_TO_ACCEPT',
      label: 'Restaurant took long to accept the order',
      confidence: Math.min(0.95, 0.5 + acceptDelay / 600_000),
      evidence: { accept_delay_seconds: Math.round(acceptDelay / 1000) },
    });
  }

  if (prepDelay !== null && prepDelay > order.prep_seconds * 1000 + 180_000) {
    reasons.push({
      reason: 'RESTAURANT_PREP_DELAY',
      label: 'Kitchen ran over the promised prep time',
      confidence: 0.85,
      evidence: {
        prep_seconds_quoted: order.prep_seconds,
        prep_seconds_actual: Math.round(prepDelay / 1000),
      },
    });
  }

  if (order.status === 'READY' && waitingForRider !== null && waitingForRider > 120_000) {
    reasons.push({
      reason: expiredOffers + declinedOffers > 0 ? 'RIDER_DECLINED_OR_TIMED_OUT' : 'NO_RIDER_AVAILABLE',
      label:
        expiredOffers + declinedOffers > 0
          ? 'Offers expired or were declined before a rider accepted'
          : 'No free rider nearby when the order became ready',
      confidence: 0.9,
      evidence: {
        waiting_for_rider_seconds: Math.round(waitingForRider / 1000),
        offers_sent: offers.length,
        offers_expired: expiredOffers,
        offers_declined: declinedOffers,
      },
    });
  }

  if (unassignedEvents > 0) {
    reasons.push({
      reason: 'RIDER_WENT_OFFLINE',
      label: 'Assigned rider went offline and the order had to be re-dispatched',
      confidence: 0.8,
      evidence: { re_assignments: unassignedEvents },
    });
  }

  if (pickupDelay !== null && pickupDelay > 300_000) {
    reasons.push({
      reason: 'RIDER_PICKUP_DELAY',
      label: 'Rider reached the restaurant late',
      confidence: 0.75,
      evidence: { pickup_delay_seconds: Math.round(pickupDelay / 1000) },
    });
  }

  if (transitDelay !== null && expectedTransit !== null && transitDelay > expectedTransit * 1_000 * 1.5) {
    reasons.push({
      reason: 'RIDER_SLOW_TRANSIT',
      label: 'Rider took longer than expected on the road',
      confidence: 0.7,
      evidence: {
        transit_seconds: Math.round(transitDelay / 1000),
        expected_seconds: Math.round(expectedTransit * 1.5),
      },
    });
  }

  if (order.surge_multiplier > 1.2) {
    reasons.push({
      reason: 'HIGH_DEMAND',
      label: 'High demand in the area (surge) slowed assignment',
      confidence: 0.6,
      evidence: { surge_multiplier: order.surge_multiplier },
    });
  }

  if (restaurant) {
    const distance = haversineMeters(
      { lat: restaurant.lat, lng: restaurant.lng },
      { lat: order.delivery_lat, lng: order.delivery_lng },
    );
    if (distance > 8000) {
      reasons.push({
        reason: 'LONG_DELIVERY_DISTANCE',
        label: 'Delivery drop is unusually far from the restaurant',
        confidence: 0.5,
        evidence: { distance_m: Math.round(distance) },
      });
    }
  }

  if (order.status === 'CANCELLED') {
    reasons.push({
      reason: 'ORDER_CANCELLED',
      label: 'Order was cancelled',
      confidence: 1,
      evidence: { cancel_reason: order.cancel_reason },
    });
  }

  reasons.sort((a, b) => b.confidence - a.confidence);

  const projected =
    order.status === 'DELIVERED'
      ? order.delivered_at
      : order.status === 'CANCELLED'
        ? null
        : now +
          (order.picked_up_at ? 0 : 300_000) +
          (restaurant && restaurant
            ? travelSeconds(haversineMeters(
                { lat: restaurant.lat, lng: restaurant.lng },
                { lat: order.delivery_lat, lng: order.delivery_lng },
              )) * 1000
            : 600_000);

  return {
    order_id: order.id,
    status: order.status,
    late: promisedAt ? (order.delivered_at ?? now) > promisedAt : false,
    late_by_seconds: lateBySeconds,
    promised_at: iso(promisedAt),
    projected_delivery_at: iso(projected ? Math.round(projected) : null),
    reasons: reasons.slice(0, 4),
    signals: {
      accept_delay_seconds: acceptDelay === null ? null : Math.round(acceptDelay / 1000),
      prep_delay_seconds: prepDelay === null ? null : Math.round(prepDelay / 1000),
      pickup_delay_seconds: pickupDelay === null ? null : Math.round(pickupDelay / 1000),
      transit_seconds: transitDelay === null ? null : Math.round(transitDelay / 1000),
      expected_transit_seconds: expectedTransit === null ? null : Math.round(expectedTransit),
      offers_sent: offers.length,
      offers_expired: expiredOffers,
      offers_declined: declinedOffers,
      surge_multiplier: order.surge_multiplier,
      speed_mps_assumed: RIDER_SPEED_MPS,
      road_factor: ROAD_FACTOR,
    },
  };
}
