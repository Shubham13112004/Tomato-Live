/** Shared domain types (row shapes + enums). */

export const ACTOR_ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const TERMINAL_STATUSES: OrderStatus[] = ['DELIVERED', 'CANCELLED'];

export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'FAILED', 'REFUNDED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const RIDER_STATUSES = ['OFFLINE', 'AVAILABLE', 'BUSY'] as const;
export type RiderStatus = (typeof RIDER_STATUSES)[number];

export const OFFER_STATUSES = ['OFFERED', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'REVOKED'] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export interface ActorRow {
  id: string;
  role: ActorRole;
  name: string;
  email: string;
  password_hash: string | null;
  is_eval: number;
  created_at: number;
}

export interface CustomerRow {
  id: string;
  actor_id: string;
  name: string;
  phone: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  created_at: number;
}

export interface RestaurantRow {
  id: string;
  actor_id: string;
  name: string;
  lat: number;
  lng: number;
  prep_seconds: number;
  created_at: number;
}

export interface RiderRow {
  id: string;
  actor_id: string;
  name: string;
  vehicle: string;
  capacity: number;
  status: RiderStatus;
  lat: number | null;
  lng: number | null;
  geo_cell: string | null;
  last_seen_at: number | null;
  created_at: number;
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  currency: string;
  items: string;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  prep_seconds: number;
  batch_id: string | null;
  surge_multiplier: number;
  dispatch_attempts: number;
  promised_at: number | null;
  tracking_token: string;
  idempotency_key: string | null;
  eval_exempt: number;
  version: number;
  created_at: number;
  updated_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  cancel_reason: string | null;
}

export interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_m: number | null;
  attempt: number;
  expires_at: number;
  created_at: number;
  responded_at: number | null;
  reason: string | null;
}

export interface OrderEventRow {
  id: string;
  order_id: string;
  type: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus | null;
  actor_id: string | null;
  actor_role: ActorRole | null;
  payload: string | null;
  created_at: number;
}

export interface OrderItem {
  name: string;
  qty: number;
  price: number; // minor units (paise)
}

/** JWT payload shape. */
export interface AuthContext {
  actorId: string;
  role: ActorRole;
  customerId?: string;
  restaurantId?: string;
  riderId?: string;
  name: string;
  isEval: boolean;
}
