/**
 * Order read authorisation.
 *
 * Accepts either:
 *   * `Authorization: Bearer <jwt>` (or `?token=<jwt>` for EventSource)
 *   * the per-order `tracking_token` returned when the order was created
 *
 * Then defers to the order service for ownership rules (owner/admin/related, or
 * eval-harness actors in eval mode).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, unauthorized } from '../lib/errors.js';
import { toAuthContext, type JwtPayload } from './auth.js';
import { actingUserFromAuth, type OrderService } from '../services/orders.js';
import type { AuthContext, OrderRow } from '../domain/types.js';

export function requestTokens(request: FastifyRequest): string[] {
  const tokens: string[] = [];
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    tokens.push(header.slice(7).trim());
  }
  const alt = request.headers['x-access-token'];
  if (typeof alt === 'string' && alt.trim()) tokens.push(alt.trim());
  const query = request.query as { token?: string } | undefined;
  if (query && typeof query.token === 'string' && query.token.trim()) tokens.push(query.token.trim());
  return tokens;
}

export function verifyJwt(app: FastifyInstance, token: string): AuthContext | null {
  try {
    return toAuthContext(app.jwt.verify<JwtPayload>(token));
  } catch {
    return null;
  }
}

/**
 * Authorises a read of `order`. Sets `request.auth` when a JWT was used.
 * Throws 401 when no credential can be validated.
 */
export async function authorizeOrderRead(
  app: FastifyInstance,
  orders: OrderService,
  request: FastifyRequest,
  order: OrderRow,
): Promise<AuthContext | null> {
  const tokens = requestTokens(request);

  if (tokens.some((token) => token === order.tracking_token)) {
    return null;
  }
  if (request.auth) {
    await orders.assertCanRead(order, actingUserFromAuth(request.auth));
    return request.auth;
  }

  let lastCode = 'MISSING_TOKEN';
  let denial: AppError | null = null;
  for (const token of tokens) {
    const auth = verifyJwt(app, token);
    if (!auth) {
      lastCode = 'INVALID_TOKEN';
      continue;
    }
    try {
      await orders.assertCanRead(order, actingUserFromAuth(auth));
      request.auth = auth;
      return auth;
    } catch (error) {
      denial = error instanceof AppError ? error : null;
      lastCode = denial?.code ?? 'ORDER_ACCESS_DENIED';
    }
  }

  // authenticated but not allowed → 403 (not 401)
  if (denial) throw denial;

  throw unauthorized(
    `Order tracking requires a JWT (Authorization header or ?token=) or this order's tracking token (${lastCode})`,
    'TRACK_UNAUTHORIZED',
  );
}
