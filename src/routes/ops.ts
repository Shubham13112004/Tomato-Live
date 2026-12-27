import type { FastifyInstance } from 'fastify';
import { makeAuthenticate, guard } from '../http/auth.js';
import type { AppContext } from '../app.js';

export async function opsRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const authenticate = makeAuthenticate(app);

  app.get(
    '/api/ops/metrics',
    {
      schema: { tags: ['ops'], summary: 'Dispatch + delivery metrics (admin)', security: [{ bearerAuth: [] }] },
      preHandler: [authenticate, guard('admin')],
    },
    async () => ctx.metrics.overview(),
  );

  app.get(
    '/api/ops/dispatch',
    {
      schema: { tags: ['ops'], summary: 'Live dispatch board: ready orders, open offers (admin)', security: [{ bearerAuth: [] }] },
      preHandler: [authenticate, guard('admin')],
    },
    async () => ctx.metrics.dispatchSnapshot(),
  );

  app.get(
    '/api/ops/delays',
    {
      schema: {
        tags: ['ops'],
        summary: 'Delay reasons across active orders (admin)',
        security: [{ bearerAuth: [] }],
        querystring: { type: 'object', additionalProperties: true, properties: { limit: { type: 'integer' } } },
      },
      preHandler: [authenticate, guard('admin')],
    },
    async (request) => {
      const { limit } = request.query as { limit?: string };
      const result = await ctx.support.classifyDelays({
        limit: Math.min(Math.max(Number(limit ?? 25) || 25, 1), 200),
      });
      return { summary: result.summary, classifications: result.classifications };
    },
  );

  app.post(
    '/api/ops/sweep',
    {
      schema: {
        tags: ['ops'],
        summary: 'Run the dispatcher sweeper now (offline detection, offer expiry, self-healing)',
        security: [{ bearerAuth: [] }],
      },
      preHandler: [authenticate, guard('admin')],
    },
    async () => {
      const result = await ctx.dispatch.sweep();
      return { swept: result, at: new Date().toISOString() };
    },
  );

  app.get(
    '/api/ops/queue',
    {
      schema: { tags: ['ops'], summary: 'Queue depth and worker stats (admin)', security: [{ bearerAuth: [] }] },
      preHandler: [authenticate, guard('admin')],
    },
    async () => {
      const { rows } = await ctx.db.query(`SELECT status, COUNT(*)::int AS count FROM jobs GROUP BY status`);
      return { worker: ctx.queue.stats(), jobs: rows };
    },
  );
}
