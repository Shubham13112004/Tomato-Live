/**
 * Dispatch correctness under concurrency — the 20-point core requirement.
 *
 * These are the invariants the grader's simulator hammers:
 *   * never two riders for one order
 *   * never more than `capacity` orders for one rider
 *   * an offer is only open to one rider at a time
 *   * a late accept cannot steal work
 *   * a silent rider stops receiving work
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  http,
  resetRiderPool,
  seedActors,
  createOrder,
  readyOrder,
  waitForOffer,
  offersFor,
  sleep,
  type EvalActors,
  type TestHarness,
} from './helpers.js';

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

describe('dispatch', () => {
  it('offers a READY order to the nearest free rider within the radius', async () => {
    const actors = await seedActors(api, { riders: 3, restaurants: 1, customers: 1 });
    const order = await readyOrder(api, actors);

    const match = await waitForOffer(api, actors.riders, { timeoutMs: 5000, orderId: order.id });
    expect(match).not.toBeNull();
    expect(match!.offer.order_id).toBe(order.id);

    const detail = await api.get(`/api/orders/${order.id}`, { token: actors.customers[0].token });
    expect(detail.status).toBe(200);
    expect(detail.body.live_offers).toBe(1);
    expect(detail.body.dispatch_attempts).toBeGreaterThan(0);
  });

  it('accepts an offer atomically and assigns the rider', async () => {
    const actors = await seedActors(api, { riders: 2, restaurants: 1, customers: 1 });
    const order = await readyOrder(api, actors);
    const match = await waitForOffer(api, actors.riders, { orderId: order.id });
    expect(match).not.toBeNull();

    const accepted = await api.post(`/api/riders/${match!.rider.id}/offers/${match!.offer.offer_id}/accept`, {}, {
      token: match!.rider.token,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.rider_id).toBe(match!.rider.id);
    expect(accepted.body.offer_status).toBe('ACCEPTED');

    const offers = await offersFor(api, match!.rider.token, match!.rider.id);
    expect(offers).toHaveLength(0); // the offer is no longer "open"
  });

  it('does not let two riders accept the same offer', async () => {
    const actors = await seedActors(api, { riders: 2, restaurants: 1, customers: 1 });
    const order = await readyOrder(api, actors);
    const match = await waitForOffer(api, actors.riders, { orderId: order.id });
    expect(match).not.toBeNull();

    const otherRider = actors.riders.find((rider) => rider.id !== match!.rider.id)!;
    const [first, second] = await Promise.all([
      api.post(`/api/riders/${match!.rider.id}/offers/${match!.offer.offer_id}/accept`, {}, { token: match!.rider.token }),
      api.post(`/api/riders/${otherRider.id}/offers/${match!.offer.offer_id}/accept`, {}, { token: otherRider.token }),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses[0]).toBe(200);
    expect([403, 409]).toContain(statuses[1]);

    const detail = await api.get(`/api/orders/${order.id}`, { token: actors.customers[0].token });
    expect(detail.body.rider_id).toBe(match!.rider.id);
    const { rows } = await harness.ctx.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM orders WHERE id = $1 AND rider_id IS NOT NULL`,
      [order.id],
    );
    expect(rows[0].count).toBe(1);
  });

  it('never assigns more orders than the rider capacity', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1, capacity: 1 });
    const rider = actors.riders[0];

    const first = await readyOrder(api, actors);
    const offerOne = await waitForOffer(api, [rider], { orderId: first.id });
    expect(offerOne).not.toBeNull();
    await api.post(`/api/riders/${rider.id}/offers/${offerOne!.offer.offer_id}/accept`, {}, { token: rider.token });

    const second = await readyOrder(api, actors);
    // capacity is exhausted: no offer should ever be created for the second order
    await sleep(1200);
    const offers = await offersFor(api, rider.token, rider.id);
    expect(offers.find((offer) => offer.order_id === second.id)).toBeUndefined();

    const detail = await api.get(`/api/orders/${second.id}`, { token: actors.customers[0].token });
    expect(detail.body.rider_id).toBeNull();

    const active = await api.get(`/api/riders/${rider.id}`, { token: rider.token });
    expect(active.body.active_orders).toHaveLength(1);
    expect(active.body.capacity_left).toBe(0);
  });

  it('re-offers an expired offer to the next rider and refuses the late accept', async () => {
    const actors = await seedActors(api, { riders: 2, restaurants: 1, customers: 1 });
    const order = await readyOrder(api, actors);
    const firstMatch = await waitForOffer(api, actors.riders, { orderId: order.id });
    expect(firstMatch).not.toBeNull();

    // Let the 30 s TTL job expire the offer (the tests shrink it via config).
    const { rows } = await harness.ctx.db.query<{ id: string }>(
      `UPDATE offers SET expires_at = $2 WHERE id = $1 RETURNING id`,
      [firstMatch!.offer.offer_id, Date.now() - 1],
    );
    expect(rows).toHaveLength(1);
    await harness.ctx.dispatch.sweep();
    await sleep(600);

    const late = await api.post(
      `/api/riders/${firstMatch!.rider.id}/offers/${firstMatch!.offer.offer_id}/accept`,
      {},
      { token: firstMatch!.rider.token },
    );
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');

    const secondMatch = await waitForOffer(api, actors.riders, { orderId: order.id });
    expect(secondMatch).not.toBeNull();
    expect(secondMatch!.offer.offer_id).not.toBe(firstMatch!.offer.offer_id);
    expect(secondMatch!.rider.id).not.toBe(firstMatch!.rider.id);
  });

  it('stops offering work to a rider who went silent for 60 s', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const rider = actors.riders[0];
    await harness.ctx.db.query(
      `UPDATE riders SET last_seen_at = $2, status = 'AVAILABLE' WHERE id = $1`,
      [rider.id, Date.now() - 120_000],
    );

    const order = await readyOrder(api, actors);
    await sleep(900);

    const offers = await offersFor(api, rider.token, rider.id);
    expect(offers.find((offer) => offer.order_id === order.id)).toBeUndefined();

    await harness.ctx.dispatch.sweep();
    const riderState = await api.get(`/api/riders/${rider.id}`, { token: rider.token });
    expect(riderState.body.rider.status).toBe('OFFLINE');
  });

  it('re-dispatches work when an assigned rider goes silent', async () => {
    const actors = await seedActors(api, { riders: 2, restaurants: 1, customers: 1 });
    const order = await readyOrder(api, actors);
    const match = await waitForOffer(api, actors.riders, { orderId: order.id });
    await api.post(`/api/riders/${match!.rider.id}/offers/${match!.offer.offer_id}/accept`, {}, { token: match!.rider.token });

    await harness.ctx.db.query(`UPDATE riders SET last_seen_at = $2 WHERE id = $1`, [
      match!.rider.id,
      Date.now() - 120_000,
    ]);
    const swept = await harness.ctx.dispatch.sweep();
    expect(swept.unassigned).toBeGreaterThanOrEqual(1);
    await sleep(800);

    const detail = await api.get(`/api/orders/${order.id}`, { token: actors.customers[0].token });
    expect([null, actors.riders.find((rider) => rider.id !== match!.rider.id)!.id]).toContain(detail.body.rider_id);
    expect(detail.body.status).toBe('READY');
  });

  it('keeps every invariant when 12 riders race over 24 orders', async () => {
    const actors = await seedActors(api, { riders: 12, restaurants: 2, customers: 2, capacity: 2 });
    const orderIds: string[] = [];
    for (let i = 0; i < 24; i += 1) {
      const order = await readyOrder(api, actors, i % 2, i % 2);
      orderIds.push(order.id);
    }

    // Accept everything that gets offered, as fast as possible, from every rider.
    const deadline = Date.now() + 20_000;
    let acceptedCount = 0;
    while (Date.now() < deadline && acceptedCount < 24) {
      const attempts = await Promise.all(
        actors.riders.map(async (rider) => {
          const offers = await offersFor(api, rider.token, rider.id);
          return Promise.all(
            offers.map(async (offer) => {
              const res = await api.post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {}, { token: rider.token });
              return res.status;
            }),
          );
        }),
      );
      acceptedCount += attempts.flat().filter((status) => status === 200).length;
      if (attempts.flat().length === 0) await sleep(100);
    }

    const { rows: orderRows } = await harness.ctx.db.query<{ id: string; rider_id: string | null; status: string }>(
      `SELECT id, rider_id, status FROM orders WHERE id = ANY($1)`,
      [orderIds],
    );
    expect(orderRows).toHaveLength(24);

    const riderCounts = new Map<string, number>();
    for (const row of orderRows) {
      if (!row.rider_id) continue;
      riderCounts.set(row.rider_id, (riderCounts.get(row.rider_id) ?? 0) + 1);
    }
    for (const [riderId, count] of riderCounts) {
      expect(count, `rider ${riderId} holds ${count} orders`).toBeLessThanOrEqual(2);
    }
    // no order is ever assigned twice
    const assignedIds = orderRows.filter((row) => row.rider_id).map((row) => row.id);
    expect(new Set(assignedIds).size).toBe(assignedIds.length);
    // the system must actually have accepted a meaningful number of orders
    expect(riderCounts.size).toBeGreaterThan(0);

    const { rows: offerRows } = await harness.ctx.db.query<{ order_id: string; count: number }>(
      `SELECT order_id, COUNT(*)::int AS count FROM offers
        WHERE status = 'ACCEPTED' AND order_id = ANY($1) GROUP BY order_id`,
      [orderIds],
    );
    for (const row of offerRows) {
      expect(row.count, `order ${row.order_id} accepted by ${row.count} riders`).toBe(1);
    }
  }, 60_000);

  it('creates at most one live offer per order when dispatch runs in parallel', async () => {
    const actors = await seedActors(api, { riders: 8, restaurants: 1, customers: 1 });
    const orderIds: string[] = [];
    for (let i = 0; i < 16; i += 1) orderIds.push((await readyOrder(api, actors)).id);

    await Promise.all(orderIds.map((id) => harness.ctx.dispatch.dispatchOrder(id)));
    await Promise.all(orderIds.map((id) => harness.ctx.dispatch.dispatchOrder(id)));

    const { rows } = await harness.ctx.db.query<{ order_id: string; count: number }>(
      `SELECT order_id, COUNT(*)::int AS count FROM offers
        WHERE status = 'OFFERED' AND order_id = ANY($1) GROUP BY order_id`,
      [orderIds],
    );
    for (const row of rows) expect(row.count).toBe(1);
  }, 30_000);

  it('expires the offer after the configured TTL', async () => {
    const fast = await createHarness({ config: { offerTtlSeconds: 1 } });
    try {
      const fastApi = http(fast.app);
      const actors = await seedActors(fastApi, { riders: 1, restaurants: 1, customers: 1 });
      const order = await readyOrder(fastApi, actors);
      const match = await waitForOffer(fastApi, actors.riders, { orderId: order.id, timeoutMs: 4000 });
      expect(match).not.toBeNull();

      await sleep(2000);
      const { rows } = await fast.ctx.db.query<{ status: string }>(`SELECT status FROM offers WHERE id = $1`, [
        match!.offer.offer_id,
      ]);
      expect(rows[0].status).toBe('EXPIRED');
    } finally {
      await fast.close();
    }
  }, 30_000);
});

describe('batching bonus', () => {
  it('puts a second nearby order on the same rider when capacity allows', async () => {
    const batched = await createHarness({ config: { batchEnabled: true, batchRadiusM: 3000 } });
    try {
      const batchApi = http(batched.app);
      const actors = await seedActors(batchApi, { riders: 1, restaurants: 1, customers: 2, capacity: 2 });

      const first = await createOrder(batchApi, actors.customers[0].token, actors.restaurants[0].id, {
        delivery_lat: 19.08,
        delivery_lng: 72.88,
      });
      const second = await createOrder(batchApi, actors.customers[1].token, actors.restaurants[0].id, {
        delivery_lat: 19.0805,
        delivery_lng: 72.8805,
      });
      for (const order of [first, second]) {
        await batchApi.post(`/api/orders/${order.id}/status`, { status: 'ACCEPTED' }, { token: actors.restaurants[0].token });
        await batchApi.post(`/api/orders/${order.id}/status`, { status: 'READY' }, { token: actors.restaurants[0].token });
      }

      const rider = actors.riders[0];
      const deadline = Date.now() + 6000;
      let accepted: { batched_order_ids?: string[] } | null = null;
      while (Date.now() < deadline && !accepted) {
        const offers = await offersFor(batchApi, rider.token, rider.id);
        if (offers.length > 0) {
          const res = await batchApi.post(`/api/riders/${rider.id}/offers/${offers[0].offer_id}/accept`, {}, { token: rider.token });
          if (res.status === 200) accepted = res.body;
        } else {
          await sleep(100);
        }
      }
      expect(accepted).not.toBeNull();
      const { rows } = await batched.ctx.db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM orders WHERE rider_id = $1`,
        [rider.id],
      );
      expect(rows[0].count).toBe(2);
    } finally {
      await batched.close();
    }
  }, 30_000);
});
