import type { FastifyInstance } from 'fastify';
import { makeAuthenticate, guard, assertSelfRider } from '../http/auth.js';
import { rateLimit } from '../http/rateLimit.js';
import { coordinate, asBag, optionalNumber, pick, clamp } from '../lib/validate.js';
import { notFound, validationError } from '../lib/errors.js';
import { actingUserFromAuth } from '../services/orders.js';
import type { AppContext } from '../app.js';

const riderParam = {
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
} as const;

const offerParam = {
  type: 'object',
  properties: { id: { type: 'string' }, offerId: { type: 'string' } },
  required: ['id', 'offerId'],
} as const;

function params(request: { params: unknown }): { id: string; offerId?: string } {
  const p = request.params as { id?: string; offerId?: string };
  if (!p?.id) throw validationError('Rider id is required', { field: 'id' });
  return { id: p.id, offerId: p.offerId };
}

export async function riderRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const authenticate = makeAuthenticate(app);

  // ------------------------------------------------------------- location --
  app.post(
    '/api/riders/:id/location',
    {
      schema: {
        tags: ['riders'],
        summary: 'Ingest a rider location ping (every ~5 s)',
        security: [{ bearerAuth: [] }],
        params: riderParam,
        body: {
          type: 'object',
          additionalProperties: true,
          properties: {
            lat: { type: 'number' },
            lng: { type: 'number' },
            speed_mps: { type: 'number' },
            bearing: { type: 'number' },
          },
        },
      },
      preHandler: [
        authenticate,
        guard('rider', 'admin'),
        rateLimit(ctx, 'location', ctx.config.locationRateLimitPerMinute),
      ],
    },
    async (request) => {
      const { id } = params(request);
      assertSelfRider(request.auth!, id);
      const body = asBag(request.body);
      const point = coordinate(pick(body, 'lat', 'latitude'), pick(body, 'lng', 'lon', 'longitude'));
      const bearing = optionalNumber(body, 'bearing', 'heading');
      return ctx.locations.ingest({
        riderId: id,
        lat: point.lat,
        lng: point.lng,
        speed_mps: optionalNumber(body, 'speed_mps', 'speed'),
        bearing: bearing === undefined ? undefined : (bearing + 360) % 360,
        accuracy_m: optionalNumber(body, 'accuracy_m', 'accuracy'),
        auth: request.auth,
      });
    },
  );

  app.post(
    '/api/riders/:id/heartbeat',
    {
      schema: {
        tags: ['riders'],
        summary: 'Keep a rider online without moving (reuses the last position)',
        security: [{ bearerAuth: [] }],
        params: riderParam,
      },
      preHandler: [authenticate, guard('rider', 'admin'), rateLimit(ctx, 'heartbeat', 600)],
    },
    async (request) => {
      const { id } = params(request);
      assertSelfRider(request.auth!, id);
      const rider = await ctx.locations.getRider(id);
      if (!rider) throw notFound('Rider not found', 'RIDER_NOT_FOUND');
      if (rider.lat === null || rider.lng === null) {
        throw validationError('Send a location ping first (lat/lng required)', { field: 'lat' });
      }
      return ctx.locations.ingest({ riderId: id, lat: rider.lat, lng: rider.lng, auth: request.auth });
    },
  );

  app.post(
    '/api/riders/:id/status',
    {
      schema: {
        tags: ['riders'],
        summary: 'Go online or offline',
        security: [{ bearerAuth: [] }],
        params: riderParam,
        body: { type: 'object', additionalProperties: true, properties: { status: { type: 'string' } } },
      },
      preHandler: [authenticate, guard('rider', 'admin')],
    },
    async (request) => {
      const { id } = params(request);
      assertSelfRider(request.auth!, id);
      const body = asBag(request.body);
      const raw = String(pick(body, 'status') ?? '').toUpperCase();
      const status = raw === 'OFFLINE' || raw === 'OFF' ? 'OFFLINE' : raw === 'ONLINE' || raw === 'ON' ? 'ONLINE' : null;
      if (!status) throw validationError('"status" must be ONLINE or OFFLINE', { field: 'status' });
      const rider = await ctx.locations.setStatus(id, status);
      return { rider_id: id, status: rider.status };
    },
  );

  // --------------------------------------------------------------- offers --
  app.get(
    '/api/riders/:id/offers',
    {
      schema: {
        tags: ['riders'],
        summary: 'Open offers for a rider',
        security: [{ bearerAuth: [] }],
        params: riderParam,
      },
      preHandler: [authenticate, guard('rider', 'admin')],
    },
    async (request) => {
      const { id } = params(request);
      assertSelfRider(request.auth!, id);
      const result = await ctx.dispatch.listOffers(id);
      return { offers: result.offers, count: result.count };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      schema: {
        tags: ['riders'],
        summary: 'Accept an offer (atomic: one rider per order, capacity enforced)',
        security: [{ bearerAuth: [] }],
        params: offerParam,
      },
      preHandler: [authenticate, guard('rider', 'admin'), rateLimit(ctx, 'offer-accept', 600)],
    },
    async (request) => {
      const { id, offerId } = params(request);
      assertSelfRider(request.auth!, id);
      const result = await ctx.dispatch.acceptOffer(id, offerId!, actingUserFromAuth(request.auth!));
      const presented = await ctx.orders.present(result.order);
      return {
        ...presented,
        order: presented,
        offer_id: offerId,
        offer_status: 'ACCEPTED',
        assigned_rider: {
          id: result.rider.id,
          name: result.rider.name,
          capacity: result.rider.capacity,
          status: result.rider.status,
        },
        batched_order_ids: result.batched_order_ids,
        batch_id: result.batch_id,
        duplicate: result.duplicate,
      };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      schema: {
        tags: ['riders'],
        summary: 'Decline an offer (order is re-offered immediately)',
        security: [{ bearerAuth: [] }],
        params: offerParam,
      },
      preHandler: [authenticate, guard('rider', 'admin')],
    },
    async (request) => {
      const { id, offerId } = params(request);
      assertSelfRider(request.auth!, id);
      await ctx.dispatch.declineOffer(id, offerId!);
      return { rider_id: id, offer_id: offerId, status: 'DECLINED' };
    },
  );

  // -------------------------------------------------------------- profile --
  app.get(
    '/api/riders/:id',
    {
      schema: {
        tags: ['riders'],
        summary: 'Rider profile with active orders',
        security: [{ bearerAuth: [] }],
        params: riderParam,
      },
      preHandler: [authenticate, guard('rider', 'admin')],
    },
    async (request) => {
      const { id } = params(request);
      assertSelfRider(request.auth!, id);
      const rider = await ctx.locations.getRider(id);
      if (!rider) throw notFound('Rider not found', 'RIDER_NOT_FOUND');
      const active = await ctx.db.query(
        `SELECT id, status, rider_id, delivery_lat, delivery_lng, total FROM orders
          WHERE rider_id = $1 AND status IN ('READY','PICKED_UP') ORDER BY created_at ASC`,
        [id],
      );
      const now = Date.now();
      return {
        rider: {
          id: rider.id,
          name: rider.name,
          status: rider.status,
          capacity: rider.capacity,
          vehicle: rider.vehicle,
          lat: rider.lat,
          lng: rider.lng,
          last_seen_at: rider.last_seen_at ? new Date(rider.last_seen_at).toISOString() : null,
          silent_for_seconds: rider.last_seen_at ? Math.round((now - rider.last_seen_at) / 1000) : null,
        },
        active_orders: active.rows,
        capacity_left: Math.max(0, rider.capacity - active.rows.length),
        offers: (await ctx.dispatch.listOffers(id)).offers,
      };
    },
  );

  app.get(
    '/api/riders',
    {
      schema: {
        tags: ['riders'],
        summary: 'List riders (admin)',
        security: [{ bearerAuth: [] }],
        querystring: {
          type: 'object',
          additionalProperties: true,
          properties: { status: { type: 'string' }, limit: { type: 'integer' } },
        },
      },
      preHandler: [authenticate, guard('admin')],
    },
    async (request) => {
      const query = request.query as { status?: string; limit?: string };
      const limit = clamp(Number(query.limit ?? 50) || 50, 1, 500);
      const values: unknown[] = [];
      let where = '';
      if (query.status) {
        values.push(query.status.toUpperCase());
        where = `WHERE status = $1`;
      }
      values.push(limit);
      const { rows } = await ctx.db.query(
        `SELECT id, name, status, capacity, lat, lng, last_seen_at FROM riders ${where}
          ORDER BY last_seen_at DESC NULLS LAST LIMIT $${values.length}`,
        values,
      );
      return { riders: rows, count: rows.length };
    },
  );

  app.get(
    '/api/riders/available',
    {
      schema: {
        tags: ['riders'],
        summary: 'Nearest available riders to a point (admin)',
        security: [{ bearerAuth: [] }],
        querystring: {
          type: 'object',
          additionalProperties: true,
          properties: { lat: { type: 'number' }, lng: { type: 'number' }, radius_m: { type: 'number' } },
        },
      },
      preHandler: [authenticate, guard('admin')],
    },
    async (request) => {
      const query = request.query as { lat?: string; lng?: string; radius_m?: string };
      const point = coordinate(query.lat, query.lng);
      const radius = clamp(Number(query.radius_m ?? 5000) || 5000, 100, 30_000);
      const candidates = await ctx.locations.nearestRiders(point, radius);
      return {
        origin: point,
        radius_m: radius,
        riders: candidates.map((candidate) => ({
          id: candidate.rider.id,
          name: candidate.rider.name,
          distance_m: candidate.distance_m,
          active_orders: candidate.active_orders,
          capacity: candidate.rider.capacity,
          status: candidate.rider.status,
        })),
      };
    },
  );
}
