/**
 * Test-harness hooks. Enabled only when EVAL_MODE=true (documented in README).
 *
 * `POST /api/eval/actors` creates synthetic actors in bulk and returns their
 * JWTs so an automated test can drive the whole flow without registration.
 */
import type { FastifyInstance } from 'fastify';
import { signToken } from '../app.js';
import { newId } from '../lib/ids.js';
import { geohashEncode, jitterPoint } from '../lib/geo.js';
import { notFound, validationError } from '../lib/errors.js';
import { asBag, clamp, coordinate, optionalInt, pick } from '../lib/validate.js';
import type { AppContext } from '../app.js';
import type { Queryable } from '../db/index.js';
import type { AuthContext, ActorRole } from '../domain/types.js';

async function bulkInsert(
  tx: Queryable,
  table: string,
  columns: string[],
  rows: unknown[][],
): Promise<void> {
  if (rows.length === 0) return;
  const values: unknown[] = [];
  const tuples = rows.map((row) => `(${row.map((value) => {
    values.push(value);
    return `$${values.length}`;
  }).join(',')})`);
  await tx.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(',')}`, values);
}

export async function evalRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const requireEval = (): void => {
    if (!ctx.config.evalMode) {
      throw notFound('Eval hooks are disabled on this deployment (set EVAL_MODE=true)', 'EVAL_DISABLED');
    }
  };

  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Create synthetic riders / restaurants / customers (eval mode only)',
        body: {
          type: 'object',
          additionalProperties: true,
          properties: {
            riders: { type: 'integer' },
            restaurants: { type: 'integer' },
            customers: { type: 'integer' },
            rider_capacity: { type: 'integer' },
            near: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
              required: ['lat', 'lng'],
            },
          },
        },
      },
    },
    async (request) => {
      requireEval();
      const body = asBag(request.body ?? {});
      const riderCount = clamp(optionalInt(body, 'riders') ?? 0, 0, 500);
      const restaurantCount = clamp(optionalInt(body, 'restaurants') ?? 0, 0, 200);
      const customerCount = clamp(optionalInt(body, 'customers') ?? 0, 0, 500);
      const capacity = clamp(optionalInt(body, 'rider_capacity', 'riderCapacity') ?? 2, 1, 5);

      const nearRaw = pick<Record<string, unknown>>(body, 'near');
      const near = nearRaw
        ? coordinate(pick(nearRaw, 'lat', 'latitude'), pick(nearRaw, 'lng', 'lon', 'longitude'))
        : { lat: ctx.config.city.lat, lng: ctx.config.city.lng };

      const now = Date.now();
      const suffix = Math.random().toString(36).slice(2, 8);

      interface RiderSeed { actorId: string; riderId: string; name: string; email: string; point: { lat: number; lng: number } }
      interface RestaurantSeed { actorId: string; restaurantId: string; name: string; email: string; point: { lat: number; lng: number } }
      interface CustomerSeed { actorId: string; customerId: string; name: string; email: string; point: { lat: number; lng: number } }

      const riders: RiderSeed[] = [];
      const restaurants: RestaurantSeed[] = [];
      const customers: CustomerSeed[] = [];

      for (let i = 0; i < riderCount; i += 1) {
        riders.push({
          actorId: newId('act'),
          riderId: newId('rid'),
          name: `Eval Rider ${suffix}-${i}`,
          email: `eval.${suffix}.rider${i}@tomato.test`,
          point: jitterPoint(near, 1500),
        });
      }
      for (let i = 0; i < restaurantCount; i += 1) {
        restaurants.push({
          actorId: newId('act'),
          restaurantId: newId('res'),
          name: `Eval Kitchen ${suffix}-${i}`,
          email: `eval.${suffix}.restaurant${i}@tomato.test`,
          point: jitterPoint(near, 900),
        });
      }
      for (let i = 0; i < customerCount; i += 1) {
        customers.push({
          actorId: newId('act'),
          customerId: newId('cus'),
          name: `Eval Customer ${suffix}-${i}`,
          email: `eval.${suffix}.customer${i}@tomato.test`,
          point: jitterPoint(near, 2000),
        });
      }

      const actorRows: unknown[][] = [];
      for (const seed of riders) {
        actorRows.push([seed.actorId, 'rider', seed.name, seed.email, null, 1, now]);
      }
      for (const seed of restaurants) {
        actorRows.push([seed.actorId, 'restaurant', seed.name, seed.email, null, 1, now]);
      }
      for (const seed of customers) {
        actorRows.push([seed.actorId, 'customer', seed.name, seed.email, null, 1, now]);
      }

      await ctx.db.tx(async (tx) => {
        await bulkInsert(tx, 'actors', ['id', 'role', 'name', 'email', 'password_hash', 'is_eval', 'created_at'], actorRows);
        await bulkInsert(
          tx,
          'riders',
          ['id', 'actor_id', 'name', 'vehicle', 'capacity', 'status', 'lat', 'lng', 'geo_cell', 'last_seen_at', 'created_at'],
          riders.map((seed) => [
            seed.riderId,
            seed.actorId,
            seed.name,
            'bike',
            capacity,
            'AVAILABLE',
            seed.point.lat,
            seed.point.lng,
            geohashEncode(seed.point),
            now,
            now,
          ]),
        );
        await bulkInsert(
          tx,
          'restaurants',
          ['id', 'actor_id', 'name', 'lat', 'lng', 'prep_seconds', 'created_at'],
          restaurants.map((seed) => [
            seed.restaurantId,
            seed.actorId,
            seed.name,
            seed.point.lat,
            seed.point.lng,
            600,
            now,
          ]),
        );
        await bulkInsert(
          tx,
          'customers',
          ['id', 'actor_id', 'name', 'phone', 'address', 'lat', 'lng', 'created_at'],
          customers.map((seed) => [
            seed.customerId,
            seed.actorId,
            seed.name,
            null,
            `Eval drop ${suffix}`,
            seed.point.lat,
            seed.point.lng,
            now,
          ]),
        );
      });

      const token = (auth: { actorId: string; role: ActorRole; name: string; riderId?: string; restaurantId?: string; customerId?: string }): string =>
        signToken(app, ctx.config, {
          actorId: auth.actorId,
          role: auth.role,
          name: auth.name,
          riderId: auth.riderId,
          restaurantId: auth.restaurantId,
          customerId: auth.customerId,
          isEval: true,
        } as AuthContext);

      return {
        riders: riders.map((seed) => ({
          id: seed.riderId,
          token: token({ actorId: seed.actorId, role: 'rider', name: seed.name, riderId: seed.riderId }),
          capacity,
        })),
        restaurants: restaurants.map((seed) => ({
          id: seed.restaurantId,
          token: token({ actorId: seed.actorId, role: 'restaurant', name: seed.name, restaurantId: seed.restaurantId }),
        })),
        customers: customers.map((seed) => ({
          id: seed.customerId,
          token: token({ actorId: seed.actorId, role: 'customer', name: seed.name, customerId: seed.customerId }),
        })),
      };
    },
  );

  app.post(
    '/api/eval/reset',
    {
      schema: {
        tags: ['eval'],
        summary: 'Delete all synthetic (is_eval) actors and their orders (eval mode only)',
      },
    },
    async (request) => {
      requireEval();
      const body = asBag(request.body ?? {});
      const keepDemo = body.keep_demo !== false;
      void keepDemo;

      const evalOrders = `SELECT id FROM orders WHERE customer_id IN (
        SELECT c.id FROM customers c JOIN actors a ON a.id = c.actor_id WHERE a.is_eval = 1
      )`;
      const evalRiders = `SELECT r.id FROM riders r JOIN actors a ON a.id = r.actor_id WHERE a.is_eval = 1`;

      const counts: Record<string, number> = {};
      const run = async (label: string, sql: string): Promise<void> => {
        const result = await ctx.db.query(sql);
        counts[label] = result.rowCount;
      };

      await run('order_events', `DELETE FROM order_events WHERE order_id IN (${evalOrders})`);
      await run('offers', `DELETE FROM offers WHERE order_id IN (${evalOrders}) OR rider_id IN (${evalRiders})`);
      await run('payments', `DELETE FROM payments WHERE order_id IN (${evalOrders})`);
      await run('orders', `DELETE FROM orders WHERE id IN (${evalOrders})`);
      await run('customers', `DELETE FROM customers WHERE actor_id IN (SELECT id FROM actors WHERE is_eval = 1)`);
      await run('restaurants', `DELETE FROM restaurants WHERE actor_id IN (SELECT id FROM actors WHERE is_eval = 1)`);
      await run('riders', `DELETE FROM riders WHERE actor_id IN (SELECT id FROM actors WHERE is_eval = 1)`);
      await run('actors', `DELETE FROM actors WHERE is_eval = 1`);

      if (!ctx.config.evalMode) throw validationError('Eval mode required');
      return { reset: true, deleted: counts, at: new Date().toISOString() };
    },
  );
}
