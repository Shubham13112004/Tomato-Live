import type { FastifyInstance, FastifyRequest } from 'fastify';
import { makeAuthenticate, guard } from '../http/auth.js';
import { authorizeOrderRead } from '../http/orderAuth.js';
import { rateLimit } from '../http/rateLimit.js';
import { notFound, unauthorized, validationError } from '../lib/errors.js';
import {
  asBag,
  coordinate,
  optionalCoordinate,
  optionalInt,
  optionalNumber,
  optionalString,
  pick,
  requiredString,
} from '../lib/validate.js';
import { actingUserFromAuth } from '../services/orders.js';
import { AppError } from '../lib/errors.js';
import type { AppContext } from '../app.js';
import type { OrderItem } from '../domain/types.js';

const idParam = {
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
} as const;

function parseItems(raw: unknown): OrderItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry, index) => {
    if (typeof entry === 'string') return { name: entry, qty: 1, price: 0 };
    if (!entry || typeof entry !== 'object') return { name: `Item ${index + 1}`, qty: 1, price: 0 };
    const bag = entry as Record<string, unknown>;
    const name = String(pick(bag, 'name', 'title', 'item', 'dish') ?? `Item ${index + 1}`);
    const qtyRaw = Number(pick(bag, 'qty', 'quantity', 'count') ?? 1);
    const priceRaw = Number(pick(bag, 'price', 'unit_price', 'unitPrice', 'amount') ?? 0);
    return {
      name,
      qty: Number.isFinite(qtyRaw) && qtyRaw > 0 ? Math.floor(qtyRaw) : 1,
      price: Number.isFinite(priceRaw) && priceRaw >= 0 ? Math.floor(priceRaw) : 0,
    };
  });
}

function idOf(request: FastifyRequest): string {
  const params = request.params as { id?: string };
  if (!params?.id) throw validationError('Order id is required', { field: 'id' });
  return params.id;
}

export async function orderRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const authenticate = makeAuthenticate(app);

  // ---------------------------------------------------------------- create --
  app.post(
    '/api/orders',
    {
      schema: {
        tags: ['orders'],
        summary: 'Create an order (idempotent via Idempotency-Key)',
        security: [{ bearerAuth: [] }],
        headers: {
          type: 'object',
          properties: { 'idempotency-key': { type: 'string' } },
          required: [],
        },
        body: {
          type: 'object',
          additionalProperties: true,
          properties: {
            restaurant_id: { type: 'string' },
            items: { type: 'array', items: { type: 'object', additionalProperties: true } },
            total: { type: 'number' },
            delivery_lat: { type: 'number' },
            delivery_lng: { type: 'number' },
            delivery_address: { type: 'string' },
          },
        },
      },
      preHandler: [authenticate, guard('customer', 'admin'), rateLimit(ctx, 'orders-create')],
    },
    async (request, reply) => {
      const body = asBag(request.body);
      const actor = actingUserFromAuth(request.auth!);

      const headerKey = request.headers['idempotency-key'] ?? request.headers['x-idempotency-key'];
      const idempotencyKey = typeof headerKey === 'string' && headerKey.trim() ? headerKey.trim() : undefined;

      const restaurantId = requiredString(body, 'restaurant_id', 'restaurantId');

      let delivery = optionalCoordinate(body);
      const nested = pick<Record<string, unknown>>(body, 'delivery', 'drop', 'delivery_address');
      if (!delivery && nested && typeof nested === 'object') {
        const bag = nested as Record<string, unknown>;
        delivery = coordinate(pick(bag, 'lat', 'latitude'), pick(bag, 'lng', 'lon', 'longitude'));
      }

      const result = await ctx.orders.create(
        {
          restaurant_id: restaurantId,
          items: parseItems(pick(body, 'items', 'line_items', 'lineItems')),
          total: optionalInt(body, 'total', 'amount', 'total_amount'),
          currency: optionalString(body, 'currency'),
          delivery: delivery
            ? { ...delivery, address: optionalString(body, 'delivery_address', 'address') }
            : undefined,
          prep_seconds: optionalNumber(body, 'prep_seconds', 'prepSeconds'),
        },
        actor,
        idempotencyKey,
      );

      reply.code(result.statusCode);
      if (result.replay) reply.header('Idempotent-Replay', 'true');
      if (idempotencyKey) reply.header('Idempotency-Key', idempotencyKey);
      const presented = result.body.order as Record<string, unknown>;
      // Order fields are exposed at the top level (convenient for clients) and
      // under `order` (explicit). The same body is replayed for duplicate keys.
      return { ...presented, order: presented, payment: result.body.payment };
    },
  );

  // ------------------------------------------------------------------ read --
  app.get(
    '/api/orders/:id',
    {
      schema: {
        tags: ['orders'],
        summary: 'Fetch an order (status, totals, ETA, rider)',
        security: [{ bearerAuth: [] }],
        params: idParam,
      },
    },
    async (request) => {
      const order = await ctx.orders.getById(idOf(request));
      await authorizeOrderRead(app, ctx.orders, request, order);
      const presented = await ctx.orders.present(order);
      return { ...presented, order: presented };
    },
  );

  app.get(
    '/api/orders',
    {
      schema: {
        tags: ['orders'],
        summary: 'List orders visible to the caller',
        security: [{ bearerAuth: [] }],
        querystring: {
          type: 'object',
          additionalProperties: true,
          properties: { status: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } },
        },
      },
      preHandler: [authenticate],
    },
    async (request) => {
      const query = request.query as Record<string, string | undefined>;
      const result = await ctx.orders.list({
        actor: actingUserFromAuth(request.auth!),
        status: query.status ?? null,
        limit: query.limit ? Number(query.limit) : undefined,
        offset: query.offset ? Number(query.offset) : undefined,
      });
      return { orders: result.orders, count: result.orders.length, total: result.total };
    },
  );

  app.get(
    '/api/orders/:id/events',
    {
      schema: {
        tags: ['orders'],
        summary: 'Immutable order timeline',
        security: [{ bearerAuth: [] }],
        params: idParam,
      },
    },
    async (request) => {
      const order = await ctx.orders.getById(idOf(request));
      await authorizeOrderRead(app, ctx.orders, request, order);
      return { order_id: order.id, events: await ctx.orders.timeline(order.id, 200) };
    },
  );

  app.get(
    '/api/orders/:id/eta',
    {
      schema: { tags: ['orders'], summary: 'Current ETA breakdown', security: [{ bearerAuth: [] }], params: idParam },
    },
    async (request) => {
      const order = await ctx.orders.getById(idOf(request));
      await authorizeOrderRead(app, ctx.orders, request, order);
      const presented = await ctx.orders.present(order);
      return { order_id: order.id, status: order.status, eta: (presented as { eta: unknown }).eta };
    },
  );

  // ------------------------------------------------------------- lifecycle --
  app.post(
    '/api/orders/:id/status',
    {
      schema: {
        tags: ['orders'],
        summary: 'Move an order through its state machine',
        description:
          'Legal transitions: PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED. Cancellation rules: customer until READY, restaurant until PICKED_UP, admin always.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: {
          type: 'object',
          additionalProperties: true,
          properties: { status: { type: 'string' }, reason: { type: 'string' } },
        },
      },
      preHandler: [authenticate, guard('customer', 'restaurant', 'rider', 'admin'), rateLimit(ctx, 'orders-status')],
    },
    async (request) => {
      const body = asBag(request.body);
      const statusInput = pick(body, 'status', 'to_status', 'toStatus', 'to', 'next_status');
      if (typeof statusInput !== 'string' || !statusInput.trim()) {
        throw validationError('"status" is required', { field: 'status' });
      }
      const result = await ctx.orders.transition(
        idOf(request),
        statusInput,
        actingUserFromAuth(request.auth!),
        { reason: optionalString(body, 'reason'), payload: { source: 'api' } },
      );
      const presented = await ctx.orders.present(result.order);
      return {
        ...presented,
        order: presented,
        changed: result.changed,
        previous_status: result.changed ? undefined : result.order.status,
      };
    },
  );

  app.post(
    '/api/orders/:id/cancel',
    {
      schema: {
        tags: ['orders'],
        summary: 'Cancel an order (convenience wrapper around /status)',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: { type: 'object', additionalProperties: true, properties: { reason: { type: 'string' } } },
      },
      preHandler: [authenticate, guard('customer', 'restaurant', 'admin')],
    },
    async (request) => {
      const body = asBag(request.body ?? {});
      const result = await ctx.orders.transition(idOf(request), 'CANCELLED', actingUserFromAuth(request.auth!), {
        reason: optionalString(body, 'reason') ?? 'cancelled_by_user',
        payload: { source: 'api' },
      });
      const presented = await ctx.orders.present(result.order);
      return { ...presented, order: presented, changed: result.changed };
    },
  );

  app.post(
    '/api/orders/:id/dispatch',
    {
      schema: {
        tags: ['ops'],
        summary: 'Re-run dispatch for an order (admin)',
        security: [{ bearerAuth: [] }],
        params: idParam,
      },
      preHandler: [authenticate, guard('admin')],
    },
    async (request) => {
      const order = await ctx.orders.getById(idOf(request));
      const outcome = await ctx.dispatch.dispatchOrder(order.id);
      const refreshed = await ctx.orders.getById(order.id);
      const presented = await ctx.orders.present(refreshed);
      return { dispatch: outcome, order: presented };
    },
  );

  // ------------------------------------------------------------------ SSE --
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['orders'],
        summary: 'Live tracking stream (Server-Sent Events)',
        description:
          'Events: `snapshot`, `status`, `rider_location`, `eta`, `dispatch`, `payment_succeeded`. Auth: `Authorization: Bearer <jwt>` or `?token=<jwt>` (EventSource cannot set headers). The per-order `tracking_token` returned at creation also works.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        querystring: {
          type: 'object',
          additionalProperties: true,
          properties: { token: { type: 'string' } },
        },
      },
    },
    async (request, reply) => {
      const order = await ctx.orders.findById(idOf(request));
      if (!order) throw notFound(`Order ${idOf(request)} not found`, 'ORDER_NOT_FOUND');
      await authorizeOrderRead(app, ctx.orders, request, order);

      await ctx.tracking.attach(reply, order.id);
      return reply;
    },
  );
}
