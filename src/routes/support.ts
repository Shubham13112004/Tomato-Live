import type { FastifyInstance } from 'fastify';
import { makeAuthenticate, guard } from '../http/auth.js';
import { rateLimit } from '../http/rateLimit.js';
import { asBag, optionalString, pick, requiredString } from '../lib/validate.js';
import { actingUserFromAuth } from '../services/orders.js';
import { TOOL_CATALOG } from '../services/support.js';
import type { AppContext } from '../app.js';

export async function supportRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const authenticate = makeAuthenticate(app);

  app.post(
    '/api/support/ask',
    {
      schema: {
        tags: ['support'],
        summary: 'Grounded support answer ("where is my order?", "why is it late?")',
        description:
          'Runs a tool-calling agent over live order data. The answer only contains facts returned by the tools (`tools_used` + `facts` are returned for verification).',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          additionalProperties: true,
          properties: {
            message: { type: 'string' },
            question: { type: 'string' },
            order_id: { type: 'string' },
          },
        },
      },
      preHandler: [
        authenticate,
        guard('customer', 'restaurant', 'rider', 'admin'),
        rateLimit(ctx, 'support', 120),
      ],
    },
    async (request) => {
      const body = asBag(request.body);
      const message =
        optionalString(body, 'message') ?? optionalString(body, 'question') ?? requiredString(body, 'message');
      const orderId = optionalString(body, 'order_id', 'orderId');
      const answer = await ctx.support.ask({
        message,
        order_id: orderId,
        actor: actingUserFromAuth(request.auth!),
      });
      return answer;
    },
  );

  app.post(
    '/api/support/classify-delays',
    {
      schema: {
        tags: ['support'],
        summary: 'Classify delay reasons for ops (batch)',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          additionalProperties: true,
          properties: {
            order_ids: { type: 'array', items: { type: 'string' } },
            limit: { type: 'integer' },
            only_late: { type: 'boolean' },
          },
        },
      },
      preHandler: [authenticate, guard('admin')],
    },
    async (request) => {
      const body = asBag(request.body ?? {});
      const orderIds = Array.isArray(body.order_ids)
        ? (body.order_ids as unknown[]).filter((id): id is string => typeof id === 'string')
        : undefined;
      const limit = typeof body.limit === 'number' ? body.limit : undefined;
      const onlyLate = body.only_late === true || body.only_late === 'true';
      const result = await ctx.support.classifyDelays({ order_ids: orderIds, limit, only_late: onlyLate });
      return {
        summary: result.summary,
        count: result.classifications.length,
        classifications: result.classifications,
      };
    },
  );

  app.get(
    '/api/support/tools',
    { schema: { tags: ['support'], summary: 'Tool catalog used by the support agent (public)' } },
    async () => ({
      planner: ctx.config.llm ? 'llm+deterministic-fallback' : 'deterministic',
      model: ctx.config.llm?.model ?? null,
      tools: TOOL_CATALOG,
      guarantees: [
        'answers are built from tool output only',
        'no status/ETA is ever inferred without a tool result',
        'order access is checked before any tool runs',
      ],
    }),
  );

  app.get(
    '/api/support/logs',
    {
      schema: {
        tags: ['support'],
        summary: 'Recent support transcripts (admin)',
        security: [{ bearerAuth: [] }],
        querystring: { type: 'object', additionalProperties: true, properties: { limit: { type: 'integer' } } },
      },
      preHandler: [authenticate, guard('admin')],
    },
    async (request) => {
      const { limit } = request.query as { limit?: string };
      const take = Math.min(Math.max(Number(limit ?? 25) || 25, 1), 200);
      const { rows } = await ctx.db.query(
        `SELECT * FROM support_logs ORDER BY created_at DESC LIMIT $1`,
        [take],
      );
      return {
        logs: rows.map((row) => {
          const r = row as Record<string, unknown>;
          return {
            ...r,
            grounded: Boolean(r.grounded),
            tools: typeof r.tools === 'string' ? safeParse(r.tools) : r.tools,
            created_at: new Date(Number(r.created_at)).toISOString(),
          };
        }),
      };
    },
  );
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
