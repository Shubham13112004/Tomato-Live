/**
 * Auth, roles, validation, error envelope, idempotency, feature flags.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHarness,
  createAdmin,
  http,
  register,
  seedActors,
  createOrder,
  type TestHarness,
} from './helpers.js';

let harness: TestHarness;
let api: ReturnType<typeof http>;

beforeAll(async () => {
  harness = await createHarness();
  api = http(harness.app);
});

afterAll(async () => {
  await harness.close();
});

describe('health & docs', () => {
  it('exposes liveness, readiness and OpenAPI', async () => {
    const health = await api.get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');

    const ready = await api.get('/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.ready).toBe(true);

    const spec = await api.get('/docs/json');
    expect(spec.status).toBe(200);
    expect(spec.body.openapi).toMatch(/^3\./);
    expect(Object.keys(spec.body.paths)).toEqual(
      expect.arrayContaining(['/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location', '/api/payments/webhook']),
    );
  });
});

describe('auth', () => {
  it('registers, logs in and returns a JWT with the right claims', async () => {
    const email = `cust.${Date.now()}@example.com`;
    const registered = await api.post('/api/auth/register', {
      role: 'customer',
      name: 'Riya',
      email,
      password: 'SuperSecret123!',
      lat: 19.08,
      lng: 72.88,
    });
    expect(registered.status).toBe(201);
    expect(registered.body.token).toBeTypeOf('string');
    expect(registered.body.actor.role).toBe('customer');

    const login = await api.post('/api/auth/login', { email, password: 'SuperSecret123!' });
    expect(login.status).toBe(200);
    expect(login.body.token).toBeTypeOf('string');

    const me = await api.get('/api/auth/me', { token: login.body.token });
    expect(me.status).toBe(200);
    expect(me.body.actor.email).toBe(email);
  });

  it('rejects bad credentials and missing tokens with the standard envelope', async () => {
    const bad = await api.post('/api/auth/login', { email: 'nobody@example.com', password: 'wrong-pass' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(bad.body.request_id).toBeTruthy();

    const noToken = await api.get('/api/orders');
    expect(noToken.status).toBe(401);
    expect(noToken.body.error.code).toBe('UNAUTHORIZED');

    const garbage = await api.get('/api/orders', { token: 'not-a-jwt' });
    expect(garbage.status).toBe(401);
    expect(garbage.body.error.code).toBe('INVALID_TOKEN');
  });

  it('validates registration input', async () => {
    const shortPassword = await api.post('/api/auth/register', {
      role: 'customer',
      name: 'X',
      email: 'valid@example.com',
      password: '123',
    });
    expect(shortPassword.status).toBe(400);
    expect(shortPassword.body.error.code).toBe('VALIDATION_ERROR');
    expect(shortPassword.body.error.details.field).toBe('password');

    const badEmail = await api.post('/api/auth/register', {
      role: 'customer',
      name: 'X',
      email: 'not-an-email',
      password: 'SuperSecret123!',
    });
    expect(badEmail.status).toBe(400);
    expect(badEmail.body.error.details.field).toBe('email');
  });

  it('enforces role boundaries', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const rider = actors.riders[0];

    const riderPlacesOrder = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 1000 },
      { token: rider.token },
    );
    expect(riderPlacesOrder.status).toBe(403);
    expect(riderPlacesOrder.body.error.code).toBe('ROLE_FORBIDDEN');

    const riderTouchesOtherRider = await api.post(
      `/api/riders/${actors.riders[0].id}/location`,
      { lat: 19.1, lng: 72.9 },
      { token: actors.customers[0].token },
    );
    expect(riderTouchesOtherRider.status).toBe(403);

    const admin = await createAdmin(harness);
    const metrics = await api.get('/api/ops/metrics', { token: admin.token });
    expect(metrics.status).toBe(200);
    const customerMetrics = await api.get('/api/ops/metrics', { token: actors.customers[0].token });
    expect(customerMetrics.status).toBe(403);
  });

  it('rejects invalid input with field-level detail', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const badLocation = await api.post(
      `/api/riders/${actors.riders[0].id}/location`,
      { lat: 200, lng: 72 },
      { token: actors.riders[0].token },
    );
    expect(badLocation.status).toBe(400);
    expect(badLocation.body.error.code).toBe('VALIDATION_ERROR');
    expect(badLocation.body.error.details.field).toBe('lat');

    const missingRestaurant = await api.post(
      '/api/orders',
      { items: [] },
      { token: actors.customers[0].token },
    );
    expect(missingRestaurant.status).toBe(400);
    expect(missingRestaurant.body.error.details.field).toBe('restaurant_id');

    const unknownRestaurant = await api.post(
      '/api/orders',
      { restaurant_id: 'res_missing', total: 1000 },
      { token: actors.customers[0].token },
    );
    expect(unknownRestaurant.status).toBe(404);
    expect(unknownRestaurant.body.error.code).toBe('RESTAURANT_NOT_FOUND');

    const unknownOrder = await api.get('/api/orders/ord_missing', { token: actors.customers[0].token });
    expect(unknownOrder.status).toBe(404);
    expect(unknownOrder.body.error.code).toBe('ORDER_NOT_FOUND');

    const unknownRoute = await api.get('/api/nope');
    expect(unknownRoute.status).toBe(404);
    expect(unknownRoute.body.error.code).toBe('NOT_FOUND');
  });
});

describe('idempotent order creation', () => {
  it('returns the same order for a repeated Idempotency-Key', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const key = `idem-${Date.now()}`;
    const body = { restaurant_id: actors.restaurants[0].id, items: [{ name: 'A', qty: 1, price: 5000 }], total: 5000 };

    const first = await api.post('/api/orders', body, {
      token: actors.customers[0].token,
      headers: { 'idempotency-key': key },
    });
    const second = await api.post('/api/orders', body, {
      token: actors.customers[0].token,
      headers: { 'idempotency-key': key },
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.headers['idempotent-replay']).toBe('true');

    const { rows } = await harness.ctx.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM orders WHERE idempotency_key = $1`,
      [key],
    );
    expect(rows[0].count).toBe(1);
  });

  it('rejects reuse of a key with a different payload', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const key = `idem-mismatch-${Date.now()}`;
    await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 5000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': key } },
    );
    const conflict = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 9000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': key } },
    );
    expect(conflict.status).toBe(422);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSE');
  });

  it('serialises concurrent duplicates of the same key', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const key = `idem-race-${Date.now()}`;
    const body = { restaurant_id: actors.restaurants[0].id, total: 4200 };
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        api.post('/api/orders', body, {
          token: actors.customers[0].token,
          headers: { 'idempotency-key': key },
        }),
      ),
    );
    const ids = new Set(responses.filter((res) => res.status === 201).map((res) => res.body.id));
    expect(ids.size).toBe(1);
    responses.forEach((res) => expect([201, 409]).toContain(res.status));
  });
});

describe('feature flags', () => {
  it('disables eval hooks when EVAL_MODE is off', async () => {
    const off = await createHarness({ config: { evalMode: false } });
    try {
      const offApi = http(off.app);
      const res = await offApi.post('/api/eval/actors', { riders: 1, restaurants: 1, customers: 1 });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('EVAL_DISABLED');
    } finally {
      await off.close();
    }
  });

  it('rate limits when enabled', async () => {
    const limited = await createHarness({ config: { rateLimitEnabled: true, rateLimitPerMinute: 3 } });
    try {
      const limitedApi = http(limited.app);
      const customer = await register(limitedApi, 'customer');
      const restaurant = await register(limitedApi, 'restaurant');
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        const res = await limitedApi.post(
          '/api/orders',
          { restaurant_id: restaurant.actor.restaurant_id, total: 1000 + i },
          { token: customer.token, headers: { 'idempotency-key': `rl-${i}` } },
        );
        statuses.push(res.status);
      }
      expect(statuses).toContain(429);
      expect(statuses.filter((status) => status === 201).length).toBeLessThanOrEqual(3);
    } finally {
      await limited.close();
    }
  });

  it('documents demo logins and restaurants publicly', async () => {
    const accounts = await api.get('/api/demo/accounts');
    expect(accounts.status).toBe(200);
    expect(accounts.body.accounts.map((a: { role: string }) => a.role)).toEqual(
      expect.arrayContaining(['customer', 'restaurant', 'rider', 'admin']),
    );
    const restaurants = await api.get('/api/restaurants');
    expect(restaurants.status).toBe(200);
    expect(Array.isArray(restaurants.body.restaurants)).toBe(true);
  });
});

describe('order payload', () => {
  it('always includes id, status and total plus ETA metadata', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const order = await createOrder(api, actors.customers[0].token, actors.restaurants[0].id);
    expect(order.id).toMatch(/^ord_/);
    expect(order.status).toBe('PLACED');
    expect(order.total).toBe(25000);

    const fetched = await api.get(`/api/orders/${order.id}`, { token: actors.customers[0].token });
    expect(fetched.body).toMatchObject({ id: order.id, status: 'PLACED', total: 25000, payment_status: 'PENDING' });
    expect(fetched.body.eta.eta_minutes).toBeGreaterThan(0);
    expect(fetched.body.order.id).toBe(order.id);
    expect(fetched.body.tracking_token).toMatch(/^trk_/);
  });

  it('allows tracking with the order tracking token instead of a JWT', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const order = await createOrder(api, actors.customers[0].token, actors.restaurants[0].id);
    const fetched = await api.get(`/api/orders/${order.id}`, { token: actors.customers[0].token });
    const trackingToken = fetched.body.tracking_token;

    const anonymous = await api.get(`/api/orders/${order.id}/eta?token=${trackingToken}`);
    expect(anonymous.status).toBe(200);
  });
});
