/**
 * Location ingest, nearest-rider queries, ETA, SSE streaming, support agent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  createAdmin,
  http,
  register,
  resetRiderPool,
  seedActors,
  readyOrder,
  waitForOffer,
  sleep,
  type TestHarness,
} from './helpers.js';
import { geohashEncode, haversineMeters, coveringCells } from '../src/lib/geo.js';

let harness: TestHarness;
let api: ReturnType<typeof http>;

beforeAll(async () => {
  harness = await createHarness();
  api = http(harness.app);
});

beforeEach(async () => {
  await resetRiderPool(harness);
});

afterAll(async () => {
  await harness.close();
});

describe('geospatial helpers', () => {
  it('encodes and covers cells deterministically', () => {
    const point = { lat: 19.076, lng: 72.8777 };
    const cell = geohashEncode(point);
    expect(cell).toHaveLength(5);
    const cells = coveringCells(point, 5000);
    expect(cells).toContain(cell);
    expect(new Set(cells).size).toBe(cells.length);
    expect(haversineMeters(point, point)).toBe(0);
    expect(haversineMeters(point, { lat: 19.086, lng: 72.8777 })).toBeGreaterThan(1000);
  });
});

describe('location ingestion', () => {
  it('stores pings, updates the geo cell and marks the rider available', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 0, customers: 0 });
    const rider = actors.riders[0];
    const res = await api.post(
      `/api/riders/${rider.id}/location`,
      { lat: 19.08, lng: 72.88, speed_mps: 6.1, bearing: 370 },
      { token: rider.token },
    );
    expect(res.status).toBe(200);
    expect(res.body.geohash_cell).toBe(geohashEncode({ lat: 19.08, lng: 72.88 }));
    expect(res.body.status).toBe('AVAILABLE');
    expect(new Date(res.body.last_seen_at).getTime()).toBeGreaterThan(Date.now() - 5_000);

    const profile = await api.get(`/api/riders/${rider.id}`, { token: rider.token });
    expect(profile.body.rider.silent_for_seconds).toBeLessThan(5);
  });

  it('rejects pings for another rider and invalid coordinates', async () => {
    const actors = await seedActors(api, { riders: 2, restaurants: 0, customers: 0 });
    const other = await api.post(
      `/api/riders/${actors.riders[0].id}/location`,
      { lat: 19.08, lng: 72.88 },
      { token: actors.riders[1].token },
    );
    expect(other.status).toBe(403);

    const invalid = await api.post(
      `/api/riders/${actors.riders[0].id}/location`,
      { lat: 'abc', lng: 72.88 },
      { token: actors.riders[0].token },
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.details.field).toBe('lat');
  });

  it('answers nearest-rider queries sorted by distance', async () => {
    const actors = await seedActors(api, { riders: 3, restaurants: 0, customers: 0, capacity: 2 });
    const admin = await createAdmin(harness);
    await api.post(`/api/riders/${actors.riders[0].id}/location`, { lat: 19.0765, lng: 72.8777 }, { token: actors.riders[0].token });
    await api.post(`/api/riders/${actors.riders[1].id}/location`, { lat: 19.09, lng: 72.9 }, { token: actors.riders[1].token });

    const res = await api.get('/api/riders/available?lat=19.076&lng=72.8777&radius_m=5000', { token: admin.token });
    expect(res.status).toBe(200);
    const ids = res.body.riders.map((rider: { id: string }) => rider.id);
    expect(ids).toContain(actors.riders[0].id);
    expect(ids.indexOf(actors.riders[0].id)).toBeLessThan(Math.max(1, ids.indexOf(actors.riders[1].id)));
    const first = res.body.riders[0];
    expect(first.distance_m).toBeGreaterThanOrEqual(0);
  });

  it('marks riders offline after the silence window and revokes their offers', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const rider = actors.riders[0];
    await api.post(`/api/riders/${rider.id}/location`, { lat: 19.076, lng: 72.8777 }, { token: rider.token });

    await harness.ctx.db.query(`UPDATE riders SET last_seen_at = $2 WHERE id = $1`, [rider.id, Date.now() - 61_000]);
    const swept = await harness.ctx.dispatch.sweep();
    expect(swept.offline).toBeGreaterThanOrEqual(1);

    const profile = await api.get(`/api/riders/${rider.id}`, { token: rider.token });
    expect(profile.body.rider.status).toBe('OFFLINE');
  });
});

describe('ETA', () => {
  it('produces a sensible ETA and shrinks as the rider approaches', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const order = await readyOrder(api, actors);
    const match = await waitForOffer(api, actors.riders, { orderId: order.id, timeoutMs: 5000 });
    expect(match).not.toBeNull();
    await api.post(`/api/riders/${match!.rider.id}/offers/${match!.offer.offer_id}/accept`, {}, { token: match!.rider.token });

    await api.post(`/api/riders/${match!.rider.id}/location`, { lat: 19.2, lng: 72.95 }, { token: match!.rider.token });
    const far = await api.get(`/api/orders/${order.id}/eta`, { token: actors.customers[0].token });
    expect(far.body.eta.eta_minutes).toBeGreaterThan(0);
    expect(far.body.eta.eta_minutes).toBeLessThan(120);

    const detail = await api.get(`/api/orders/${order.id}`, { token: actors.customers[0].token });
    const target = detail.body.delivery;
    await api.post(
      `/api/riders/${match!.rider.id}/location`,
      { lat: target.lat - 0.0005, lng: target.lng - 0.0005 },
      { token: match!.rider.token },
    );
    const near = await api.get(`/api/orders/${order.id}/eta`, { token: actors.customers[0].token });
    expect(near.body.eta.eta_seconds).toBeLessThan(far.body.eta.eta_seconds);
    expect(near.body.eta.phase).toBe('RIDER_TO_RESTAURANT');
  });
});

describe('SSE tracking', () => {
  it('streams snapshot, status and rider location events', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const order = await readyOrder(api, actors);
    const match = await waitForOffer(api, actors.riders, { orderId: order.id, timeoutMs: 5000 });
    expect(match).not.toBeNull();
    await api.post(`/api/riders/${match!.rider.id}/offers/${match!.offer.offer_id}/accept`, {}, { token: match!.rider.token });

    await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const address = harness.app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const controller = new AbortController();
    const events: string[] = [];

    const stream = (async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/orders/${order.id}/track?token=${encodeURIComponent(actors.customers[0].token)}`, {
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (events.length < 6) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';
        for (const chunk of chunks) {
          const match2 = chunk.match(/^event: (.+)$/m);
          if (match2) events.push(match2[1].trim());
        }
      }
    })().catch(() => undefined);

    await sleep(500);
    await api.post(`/api/riders/${match!.rider.id}/location`, { lat: 19.08, lng: 72.88 }, { token: match!.rider.token });
    await sleep(600);
    await api.post(
      `/api/orders/${order.id}/status`,
      { status: 'PICKED_UP' },
      { token: match!.rider.token },
    );
    await sleep(800);
    controller.abort();
    await stream;

    expect(events[0]).toBe('snapshot');
    expect(events).toContain('rider_location');
    expect(events).toContain('status');
  }, 30_000);

  it('refuses tracking without any credential', async () => {
    const actors = await seedActors(api, { riders: 0, restaurants: 1, customers: 1 });
    const created = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 1000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': `sse-auth-${Math.random()}` } },
    );
    const res = await api.get(`/api/orders/${created.body.id}/track`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TRACK_UNAUTHORIZED');
  });
});

describe('AI support', () => {
  it('answers "where is my order" from live data only', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const order = await readyOrder(api, actors);
    const match = await waitForOffer(api, actors.customers[0].token ? actors.riders : actors.riders, {
      orderId: order.id,
      timeoutMs: 5000,
    });
    expect(match).not.toBeNull();
    await api.post(`/api/riders/${match!.rider.id}/offers/${match!.offer.offer_id}/accept`, {}, { token: match!.rider.token });
    await api.post(`/api/riders/${match!.rider.id}/location`, { lat: 19.08, lng: 72.88 }, { token: match!.rider.token });

    const res = await api.post(
      '/api/support/ask',
      { message: 'where is my order?', order_id: order.id },
      { token: actors.customers[0].token },
    );
    expect(res.status).toBe(200);
    expect(res.body.intent).toBe('where_is_my_order');
    expect(res.body.grounded).toBe(true);
    expect(res.body.status).toBe('READY');
    expect(res.body.eta_minutes).toBeGreaterThan(0);
    expect(res.body.tools_used).toEqual(expect.arrayContaining(['get_order', 'get_eta', 'get_rider_location']));
    expect(res.body.answer.toLowerCase()).toContain('ready');
    expect(res.body.rider.name).toBeTruthy();
  });

  it('explains delays with evidence and never invents data', async () => {
    const actors = await seedActors(api, { riders: 0, restaurants: 1, customers: 1 });
    const created = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 5000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': `late-${Math.random()}` } },
    );
    await api.post(`/api/orders/${created.body.id}/status`, { status: 'ACCEPTED' }, { token: actors.restaurants[0].token });
    await api.post(`/api/orders/${created.body.id}/status`, { status: 'READY' }, { token: actors.restaurants[0].token });

    const res = await api.post(
      '/api/support/ask',
      { message: 'why is it late?', order_id: created.body.id },
      { token: actors.customers[0].token },
    );
    expect(res.status).toBe(200);
    expect(res.body.intent).toBe('why_is_it_late');
    expect(res.body.grounded).toBe(true);
    expect(res.body.delay).not.toBeNull();
    expect(Array.isArray(res.body.delay.reasons)).toBe(true);
    expect(res.body.tools_used).toContain('classify_delay');
    expect(res.body.tools_used).toContain('get_dispatch_state');
  });

  it('refuses to answer for orders the caller cannot see', async () => {
    const actors = await seedActors(api, { riders: 0, restaurants: 1, customers: 1 });
    const created = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 5000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': `acl-${Math.random()}` } },
    );
    const stranger = await register(api, 'customer');
    const res = await api.post(
      '/api/support/ask',
      { message: 'where is my order?', order_id: created.body.id },
      { token: stranger.token },
    );
    expect(res.status).toBe(200);
    expect(res.body.grounded).toBe(false);
    expect(res.body.status).toBeNull();
    expect(res.body.tools_used).toEqual([]);
  });

  it('classifies delays for ops', async () => {
    const admin = await createAdmin(harness, 'Ops Analyst');
    const res = await api.post('/api/support/classify-delays', { limit: 5 }, { token: admin.token });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.classifications)).toBe(true);
    expect(res.body.summary).toBeTypeOf('object');

    const tools = await api.get('/api/support/tools');
    expect(tools.body.tools.map((tool: { name: string }) => tool.name)).toContain('classify_delay');
  });

  it('stores a transcript for every answer', async () => {
    const actors = await seedActors(api, { riders: 0, restaurants: 1, customers: 1 });
    const created = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 5000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': `log-${Math.random()}` } },
    );
    await api.post('/api/support/ask', { message: 'status?', order_id: created.body.id }, { token: actors.customers[0].token });
    const admin = await createAdmin(harness, 'Log Reader');
    const logs = await api.get('/api/support/logs?limit=5', { token: admin.token });
    expect(logs.status).toBe(200);
    expect(logs.body.logs.length).toBeGreaterThan(0);
    expect(logs.body.logs[0].tools).toBeInstanceOf(Array);
  });
});
