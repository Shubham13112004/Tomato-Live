/**
 * The order state machine is the single source of truth for what may happen to
 * an order, who may do it, and when. Route handlers never mutate status
 * directly; they call `assertTransition()` and then write the row.
 *
 * PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 *    \         \          \         \
 *     \         \          \         `-> CANCELLED (admin only)
 *      \         \          `-> CANCELLED (restaurant / admin)
 *       \         `-> CANCELLED (customer before READY, restaurant, admin)
 *        `-> CANCELLED (customer / restaurant / admin)
 *
 * Payment is an orthogonal dimension. With PAYMENT_GATE=accept an order may not
 * enter ACCEPTED until payment succeeds (unless the order was created by the
 * eval harness, which marks orders payment-exempt so dispatch can be measured
 * in isolation).
 */
import type { ActorRole, OrderStatus } from './types.js';
import { AppError, conflict, forbidden, unprocessable } from '../lib/errors.js';

export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

/** Which roles may perform each transition. `system` covers automated steps. */
const ALLOWED_ROLES: Record<string, (ActorRole | 'system')[]> = {
  'PLACED->ACCEPTED': ['restaurant', 'admin', 'system'],
  'PLACED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED->READY': ['restaurant', 'admin'],
  'ACCEPTED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'READY->PICKED_UP': ['rider', 'restaurant', 'admin'],
  'READY->CANCELLED': ['restaurant', 'admin'],
  'PICKED_UP->DELIVERED': ['rider', 'restaurant', 'admin'],
  'PICKED_UP->CANCELLED': ['admin'],
};

export const STATUS_ALIASES: Record<string, OrderStatus> = {
  PLACED: 'PLACED',
  CREATED: 'PLACED',
  PENDING: 'PLACED',
  CONFIRMED: 'ACCEPTED',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PREPARED: 'READY',
  READY_FOR_PICKUP: 'READY',
  PICKED_UP: 'PICKED_UP',
  PICKEDUP: 'PICKED_UP',
  PICKUP: 'PICKED_UP',
  OUT_FOR_DELIVERY: 'PICKED_UP',
  IN_TRANSIT: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  COMPLETED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
  CANCELED: 'CANCELLED',
};

export function normaliseStatus(input: unknown): OrderStatus | null {
  if (typeof input !== 'string') return null;
  const key = input.trim().toUpperCase().replace(/[\s-]+/g, '_');
  return STATUS_ALIASES[key] ?? null;
}

export interface TransitionContext {
  actorRole: ActorRole | 'system';
  /** true when the acting rider is the one assigned to the order */
  isAssignedRider?: boolean;
}

export interface TransitionDecision {
  ok: boolean;
  code?: string;
  message?: string;
  httpStatus?: number;
}

export function evaluateTransition(
  from: OrderStatus,
  to: OrderStatus,
  ctx: TransitionContext,
): TransitionDecision {
  if (from === to) {
    return { ok: true };
  }
  const allowed = TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    return {
      ok: false,
      code: 'ILLEGAL_TRANSITION',
      message: `Cannot move order from ${from} to ${to}`,
      httpStatus: 409,
    };
  }
  const roles = ALLOWED_ROLES[`${from}->${to}`] ?? [];
  if (!roles.includes(ctx.actorRole as ActorRole)) {
    return {
      ok: false,
      code: 'TRANSITION_FORBIDDEN',
      message: `Role ${ctx.actorRole} may not move an order from ${from} to ${to}`,
      httpStatus: 403,
    };
  }
  if (to === 'PICKED_UP' && ctx.actorRole === 'rider' && ctx.isAssignedRider === false) {
    return {
      ok: false,
      code: 'NOT_ASSIGNED_RIDER',
      message: 'Only the assigned rider can pick up this order',
      httpStatus: 403,
    };
  }
  if (to === 'DELIVERED' && ctx.actorRole === 'rider' && ctx.isAssignedRider === false) {
    return {
      ok: false,
      code: 'NOT_ASSIGNED_RIDER',
      message: 'Only the assigned rider can deliver this order',
      httpStatus: 403,
    };
  }
  return { ok: true };
}

/** Throws the right AppError when the transition is not allowed. */
export function assertTransition(from: OrderStatus, to: OrderStatus, ctx: TransitionContext): void {
  const decision = evaluateTransition(from, to, ctx);
  if (decision.ok) return;
  if (decision.httpStatus === 403) throw forbidden(decision.message!, decision.code);
  if (decision.httpStatus === 409) {
    throw conflict(decision.code!, decision.message!, {
      current_status: from,
      attempted_status: to,
      allowed_next: TRANSITIONS[from],
    });
  }
  throw unprocessable(decision.code ?? 'ILLEGAL_TRANSITION', decision.message ?? 'Illegal transition');
}

/** Timestamp column to stamp for each status. */
export const STATUS_TIMESTAMP_COLUMN: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

export function isTerminal(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

/** Guard for callers that need a hard failure with a specific code. */
export function illegalTransitionError(from: OrderStatus, to: OrderStatus, details?: Record<string, unknown>): AppError {
  return conflict('ILLEGAL_TRANSITION', `Cannot move order from ${from} to ${to}`, {
    current_status: from,
    attempted_status: to,
    allowed_next: TRANSITIONS[from],
    ...details,
  });
}
