import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';

export async function healthRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const base = () => ({
    status: 'ok',
    service: 'tomato-live',
    version: ctx.config.version,
    environment: ctx.config.env,
    time: new Date().toISOString(),
    uptime_seconds: Math.round((Date.now() - ctx.startedAt) / 1000),
    eval_mode: ctx.config.evalMode,
    docs: '/docs',
  });

  app.get('/health', { schema: { tags: ['health'], summary: 'Liveness probe (no DB)' } }, async () => base());
  app.get('/healthz', { schema: { tags: ['health'], summary: 'Liveness probe (alias)' } }, async () => base());

  app.get('/ready', { schema: { tags: ['health'], summary: 'Readiness probe (checks the database)' } }, async (_request, reply) => {
    const healthy = await ctx.db.healthy();
    reply.code(healthy ? 200 : 503);
    return { ready: healthy, database: { healthy, ...ctx.db.info() }, time: new Date().toISOString() };
  });

  app.get('/api/health', { schema: { tags: ['health'], summary: 'Deep health snapshot' } }, async (_request, reply) => {
    const healthy = await ctx.db.healthy();
    reply.code(healthy ? 200 : 503);
    return {
      ...base(),
      status: healthy ? 'ok' : 'degraded',
      database: { healthy, ...ctx.db.info() },
      queue: ctx.queue.stats(),
      sse_streams: ctx.tracking.activeStreams,
      dispatch: ctx.dispatch.stats(),
      payments: ctx.payments.stats(),
      locations: ctx.locations.stats(),
      config: {
        payment_gate: ctx.config.paymentGate,
        offer_ttl_seconds: ctx.config.offerTtlSeconds,
        rider_silence_seconds: ctx.config.riderSilenceSeconds,
        dispatch_radius_m: ctx.config.dispatchRadiusM,
        batch_enabled: ctx.config.batchEnabled,
        surge_enabled: ctx.config.surgeEnabled,
        rate_limit_enabled: ctx.config.rateLimitEnabled,
        llm_planner: Boolean(ctx.config.llm),
      },
    };
  });
}
