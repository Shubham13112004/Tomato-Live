/**
 * ETA model.
 *
 * Two phases matter for a customer:
 *   before pickup: rider -> restaurant + remaining prep + restaurant -> customer
 *   after pickup : rider -> customer + hand-over buffer
 *
 * Distance is crow-flight * ROAD_FACTOR (1.35) divided by the average
 * two-wheeler speed, so ETAs are deliberately conservative. Every location ping
 * recomputes the ETA and streams it to tracking subscribers.
 */
import { ROAD_FACTOR, RIDER_SPEED_MPS, haversineMeters } from '../lib/geo.js';
import type { OrderRow, RestaurantRow, RiderRow } from './types.js';

export const HANDOVER_SECONDS = 90;
export const PICKUP_BUFFER_SECONDS = 60;

export type DeliveryPhase =
  | 'AWAITING_PAYMENT'
  | 'AWAITING_RESTAURANT'
  | 'PREPARING'
  | 'AWAITING_RIDER'
  | 'RIDER_TO_RESTAURANT'
  | 'RIDER_WAITING_AT_RESTAURANT'
  | 'DELIVERING'
  | 'DELIVERED'
  | 'CANCELLED';

export interface EtaResult {
  phase: DeliveryPhase;
  eta_seconds: number;
  eta_at: string;
  eta_minutes: number;
  distance_to_customer_m: number | null;
  distance_to_restaurant_m: number | null;
  travel_seconds_remaining: number;
  prep_seconds_remaining: number;
  late: boolean;
  promised_at: string | null;
  updated_at: string;
}

export function travelSeconds(distanceM: number): number {
  return (distanceM * ROAD_FACTOR) / RIDER_SPEED_MPS;
}

export interface EtaInput {
  order: OrderRow;
  restaurant?: RestaurantRow | null;
  rider?: RiderRow | null;
  now: number;
}

export function computeEta({ order, restaurant, rider, now }: EtaInput): EtaResult {
  const customerPoint = { lat: order.delivery_lat, lng: order.delivery_lng };
  const restaurantPoint = restaurant ? { lat: restaurant.lat, lng: restaurant.lng } : null;
  const riderPoint = rider && rider.lat !== null && rider.lng !== null ? { lat: rider.lat, lng: rider.lng } : null;

  const distanceToCustomer = riderPoint ? haversineMeters(riderPoint, customerPoint) : null;
  const distanceToRestaurant =
    riderPoint && restaurantPoint ? haversineMeters(riderPoint, restaurantPoint) : null;
  const restaurantToCustomer = restaurantPoint ? haversineMeters(restaurantPoint, customerPoint) : null;

  let phase: DeliveryPhase = 'AWAITING_RESTAURANT';
  let seconds = 0;
  let prepRemaining = 0;

  if (order.status === 'CANCELLED') {
    phase = 'CANCELLED';
    seconds = 0;
  } else if (order.status === 'DELIVERED') {
    phase = 'DELIVERED';
    seconds = 0;
  } else if (order.payment_status === 'PENDING' && order.status === 'PLACED') {
    phase = 'AWAITING_PAYMENT';
    seconds = Math.max(1, order.prep_seconds);
  } else if (order.status === 'PLACED') {
    phase = 'AWAITING_RESTAURANT';
    // restaurant still has to accept + cook + someone has to fetch it
    seconds =
      PICKUP_BUFFER_SECONDS +
      order.prep_seconds +
      (restaurantToCustomer ? travelSeconds(restaurantToCustomer) : 600);
  } else if (order.status === 'ACCEPTED') {
    phase = 'PREPARING';
    const prepDoneAt = (order.accepted_at ?? order.created_at) + order.prep_seconds * 1000;
    prepRemaining = Math.max(0, Math.round((prepDoneAt - now) / 1000));
    const legToCustomer = restaurantToCustomer ? travelSeconds(restaurantToCustomer) : 600;
    seconds = prepRemaining + legToCustomer + PICKUP_BUFFER_SECONDS;
  } else if (order.status === 'READY') {
    if (riderPoint && distanceToRestaurant !== null) {
      phase = 'RIDER_TO_RESTAURANT';
      const leg = travelSeconds(distanceToRestaurant);
      // if the rider is basically at the restaurant, treat it as a hand-over
      if (leg < 45) phase = 'RIDER_WAITING_AT_RESTAURANT';
      seconds = leg + PICKUP_BUFFER_SECONDS + (restaurantToCustomer ? travelSeconds(restaurantToCustomer) : 600);
    } else {
      phase = 'AWAITING_RIDER';
      seconds = (restaurantToCustomer ? travelSeconds(restaurantToCustomer) : 600) + 180;
    }
  } else if (order.status === 'PICKED_UP') {
    phase = 'DELIVERING';
    seconds = (distanceToCustomer !== null ? travelSeconds(distanceToCustomer) : 900) + HANDOVER_SECONDS;
  }

  const etaMs = now + Math.round(seconds * 1000);
  const promisedAt = order.promised_at;
  return {
    phase,
    eta_seconds: Math.round(seconds),
    eta_at: new Date(etaMs).toISOString(),
    eta_minutes: Math.max(0, Math.ceil(seconds / 60)),
    distance_to_customer_m: distanceToCustomer === null ? null : Math.round(distanceToCustomer),
    distance_to_restaurant_m: distanceToRestaurant === null ? null : Math.round(distanceToRestaurant),
    travel_seconds_remaining: Math.round(seconds),
    prep_seconds_remaining: prepRemaining,
    late: promisedAt ? etaMs > promisedAt && order.status !== 'DELIVERED' : false,
    promised_at: promisedAt ? new Date(promisedAt).toISOString() : null,
    updated_at: new Date(now).toISOString(),
  };
}

/**
 * Promised delivery time used for SLA / delay analytics:
 * created + prep + travel(restaurant -> customer) + pickup buffer.
 */
export function computePromisedAt(
  createdAt: number,
  prepSeconds: number,
  restaurantToCustomerM: number,
): number {
  return Math.round(createdAt + (prepSeconds + PICKUP_BUFFER_SECONDS + travelSeconds(restaurantToCustomerM)) * 1000);
}
