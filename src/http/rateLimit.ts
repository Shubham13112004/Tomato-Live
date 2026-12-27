/** Route-level rate limiting preHandler. */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { tooManyRequests } from '../lib/errors.js';
import type { RateLimiter } from '../services/rateLimit.js';

export function rateLimit(ctx: { rateLimiter: RateLimiter; config: { rateLimitPerMinute: number } }, scope: string, limit?: number) {
  const budget = limit ?? ctx.config.rateLimitPerMinute;
  return async function rateLimitHandler(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const actor = request.auth;
    const key = `${scope}:${actor?.actorId ?? request.ip}`;
    const decision = ctx.rateLimiter.consume(key, budget);
    reply.header('X-RateLimit-Limit', decision.limit);
    reply.header('X-RateLimit-Remaining', decision.remaining);
    if (!decision.allowed) {
      reply.header('Retry-After', decision.retryAfterSeconds);
      throw tooManyRequests(`Rate limit exceeded for ${scope}. Retry in ${decision.retryAfterSeconds}s`, {
        scope,
        limit: decision.limit,
        retry_after_seconds: decision.retryAfterSeconds,
      });
    }
  };
}
