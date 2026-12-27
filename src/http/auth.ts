/**
 * JWT authentication + role guards.
 *
 * Tokens are HS256 JWTs shaped as:
 *   { sub: actorId, role, name, customer_id?, restaurant_id?, rider_id?, is_eval? }
 *
 * EventSource cannot set headers, so SSE endpoints also accept `?token=<jwt>`
 * (documented in the README).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError, forbidden, unauthorized } from '../lib/errors.js';
import type { ActorRole, AuthContext } from '../domain/types.js';

export interface JwtPayload {
  sub: string;
  role: ActorRole;
  name: string;
  customer_id?: string;
  restaurant_id?: string;
  rider_id?: string;
  is_eval?: boolean;
  iat?: number;
  exp?: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

export function toAuthContext(payload: JwtPayload): AuthContext {
  return {
    actorId: payload.sub,
    role: payload.role,
    name: payload.name,
    customerId: payload.customer_id,
    restaurantId: payload.restaurant_id,
    riderId: payload.rider_id,
    isEval: Boolean(payload.is_eval),
  };
}

function extractToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  const alt = request.headers['x-access-token'];
  if (typeof alt === 'string' && alt.trim()) return alt.trim();
  const query = request.query as Record<string, unknown> | undefined;
  if (query && typeof query.token === 'string' && query.token.trim()) return query.token.trim();
  return undefined;
}

export function makeAuthenticate(app: FastifyInstance) {
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const token = extractToken(request);
    if (!token) {
      throw unauthorized('Missing bearer token. Send "Authorization: Bearer <jwt>"');
    }
    try {
      const payload = app.jwt.verify<JwtPayload>(token);
      request.auth = toAuthContext(payload);
    } catch {
      throw unauthorized('Invalid or expired token', 'INVALID_TOKEN');
    }
  };
}

/** Guard factory: `preHandler: guard('admin','customer')`. */
export function guard(...roles: ActorRole[]) {
  return async function roleGuard(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const auth = request.auth;
    if (!auth) throw unauthorized();
    if (roles.length && !roles.includes(auth.role)) {
      throw forbidden(
        `This endpoint requires role ${roles.join(' or ')} (you are ${auth.role})`,
        'ROLE_FORBIDDEN',
      );
    }
  };
}

export function requireAuth(request: FastifyRequest): AuthContext {
  if (!request.auth) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  return request.auth;
}

/** Riders may only touch their own rider id; admins may touch any. */
export function assertSelfRider(auth: AuthContext, riderId: string): void {
  if (auth.role === 'admin') return;
  if (auth.role !== 'rider' || auth.riderId !== riderId) {
    throw forbidden('You may only act on your own rider account', 'RIDER_SCOPE_FORBIDDEN');
  }
}

export function assertSelfOrAdmin(auth: AuthContext, ownerId: string | undefined): void {
  if (auth.role === 'admin') return;
  if (!ownerId || ownerId !== auth.actorId) {
    throw forbidden('You may only act on your own account', 'SCOPE_FORBIDDEN');
  }
}
