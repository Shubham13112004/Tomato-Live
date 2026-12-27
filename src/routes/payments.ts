import type { FastifyInstance } from 'fastify';
import { makeAuthenticate, guard } from '../http/auth.js';
import { rateLimit } from '../http/rateLimit.js';
import { actingUserFromAuth } from '../services/orders.js';
import { notFound } from '../lib/errors.js';
import type { AppContext } from '../app.js';

const orderParam = {
  type: 'object',
  properties: { orderId: { type: 'string' } },
  required: ['orderId'],
} as const;

export async function paymentRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const authenticate = makeAuthenticate(app);

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['payments'],
        summary: 'Mock payment provider webhook (HMAC signed)',
        description:
          'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Forged signatures, stale timestamps and replayed event ids are rejected or de-duplicated.',
        body: {
          type: 'object',
          additionalProperties: true,
          properties: {
            id: { type: 'string' },
            type: { type: 'string' },
            data: { type: 'object', additionalProperties: true },
          },
        },
      },
      preHandler: rateLimit(ctx, 'webhook', 600),
    },
    async (request, reply) => {
      const rawBody =
        (request as { rawBody?: string }).rawBody ??
        (typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {}));
      const signatureHeader = request.headers['x-signature'];
      const result = await ctx.payments.handleWebhook({
        rawBody,
        signature: typeof signatureHeader === 'string' ? signatureHeader : undefined,
        sourceIp: request.ip,
      });
      reply.code(result.statusCode);
      return result.body;
    },
  );

  app.post(
    '/api/payments/:orderId/mock-pay',
    {
      schema: {
        tags: ['payments'],
        summary: 'Simulate a successful provider callback for an order',
        description:
          'Builds a correctly signed webhook and feeds it through the real verification pipeline — handy for the dashboard and tests.',
        security: [{ bearerAuth: [] }],
        params: orderParam,
      },
      preHandler: [authenticate, guard('customer', 'admin')],
    },
    async (request, reply) => {
      const { orderId } = request.params as { orderId: string };
      const result = await ctx.payments.mockPay(orderId, actingUserFromAuth(request.auth!));
      reply.code(result.statusCode);
      return result.body;
    },
  );

  app.get(
    '/api/payments/:orderId',
    {
      schema: {
        tags: ['payments'],
        summary: 'Payment records for an order',
        security: [{ bearerAuth: [] }],
        params: orderParam,
      },
      preHandler: [authenticate],
    },
    async (request) => {
      const { orderId } = request.params as { orderId: string };
      const order = await ctx.orders.findById(orderId);
      if (!order) throw notFound(`Order ${orderId} not found`, 'ORDER_NOT_FOUND');
      await ctx.orders.assertCanRead(order, actingUserFromAuth(request.auth!));
      return ctx.payments.forOrder(orderId);
    },
  );
}
