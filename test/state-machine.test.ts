/**
 * Order state machine, payment gate and cancellation rules.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, createAdmin, http, register, seedActors, type TestHarness } from './helpers.js';

let harness: TestHarness;
let api: ReturnType<typeof http>;

beforeAll(async () => {
  harness = await createHarness();
  api = http(harness.app);
});

afterAll(async () => {
  await harness.close();
});

async function realOrder(): Promise<{ orderId: string; customerToken: string; restaurantId: string; restaurantToken: string; riderToken?: string; riderId?: string }> {
  const customer = await register(api, 'customer');
  const restaurant = await register(api, 'restaurant');
  const riders = await seedActors(api, { riders: 1, restaurants: 0, customers: 0 });
  const res = await api.post(
    '/api/orders',
    { restaurant_id: restaurant.actor.restaurant_id, items: [{ name: 'Dal makhani', qty: 1, price: 32000 }], total: 32000 },
    { token: customer.token, headers: { 'idempotency-key': `sm-${Math.random()}` } },
  );
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return {
    orderId: res.body.id,
    customerToken: customer.token,
    restaurantId: restaurant.actor.restaurant_id,
    restaurantToken: restaurant.token,
    riderToken: riders.riders[0].token,
    riderId: riders.riders[0].id,
  };
}

describe('state machine', () => {
  it('walks the happy path PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    const created = await api.post(
      '/api/orders',
      { restaurant_id: restaurant.id, total: 15000 },
      { token: customer.token, headers: { 'idempotency-key': `path-${Math.random()}` } },
    );
    const orderId = created.body.id;

    const accepted = await api.post(`/api/orders/${orderId}/status`, { status: 'ACCEPTED' }, { token: restaurant.token });
    expect(accepted.body.status).toBe('ACCEPTED');
    expect(accepted.body.timestamps.accepted_at).toBeTruthy();

    const ready = await api.post(`/api/orders/${orderId}/status`, { status: 'READY' }, { token: restaurant.token });
    expect(ready.body.status).toBe('READY');

    // wait for dispatch to assign the rider
    let assigned: string | null = null;
    for (let i = 0; i < 60 && !assigned; i += 1) {
      const offers = await api.get(`/api/riders/${rider.id}/offers`, { token: rider.token });
      const offer = offers.body.offers?.[0];
      if (offer) {
        const res = await api.post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {}, { token: rider.token });
        if (res.status === 200) assigned = res.body.rider_id;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    expect(assigned).toBe(rider.id);

    const picked = await api.post(`/api/orders/${orderId}/status`, { status: 'PICKED_UP' }, { token: rider.token });
    expect(picked.body.status).toBe('PICKED_UP');

    const delivered = await api.post(`/api/orders/${orderId}/status`, { status: 'DELIVERED' }, { token: rider.token });
    expect(delivered.body.status).toBe('DELIVERED');

    const terminal = await api.post(`/api/orders/${orderId}/status`, { status: 'ACCEPTED' }, { token: restaurant.token });
    expect(terminal.status).toBe(409);
    expect(terminal.body.error.details.allowed_next).toEqual([]);

    const timeline = await api.get(`/api/orders/${orderId}/events`, { token: customer.token });
    const statuses = timeline.body.events.filter((e: { to_status: string }) => e.to_status).map((e: { to_status: string }) => e.to_status);
    expect(statuses).toEqual(expect.arrayContaining(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']));
  });

  it('rejects illegal jumps with an allowed_next hint', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const order = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 9000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': `illegal-${Math.random()}` } },
    );
    const jump = await api.post(
      `/api/orders/${order.body.id}/status`,
      { status: 'PICKED_UP' },
      { token: actors.restaurants[0].token },
    );
    expect(jump.status).toBe(409);
    expect(jump.body.error.code).toBe('ILLEGAL_TRANSITION');
    expect(jump.body.error.details.allowed_next).toEqual(['ACCEPTED', 'CANCELLED']);
  });

  it('accepts status aliases and is idempotent for a repeated status', async () => {
    const actors = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const order = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 9000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': `alias-${Math.random()}` } },
    );
    const first = await api.post(`/api/orders/${order.body.id}/status`, { status: 'confirmed' }, { token: actors.restaurants[0].token });
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('ACCEPTED');

    const repeat = await api.post(`/api/orders/${order.body.id}/status`, { status: 'ACCEPTED' }, { token: actors.restaurants[0].token });
    expect(repeat.status).toBe(200);
    expect(repeat.body.changed).toBe(false);

    const bogus = await api.post(`/api/orders/${order.body.id}/status`, { status: 'TELEPORTED' }, { token: actors.restaurants[0].token });
    expect(bogus.status).toBe(422);
    expect(bogus.body.error.code).toBe('INVALID_STATUS');
  });

  it('gates acceptance on payment for real accounts, then accepts automatically', async () => {
    const order = await realOrder();

    const blocked = await api.post(`/api/orders/${order.orderId}/status`, { status: 'ACCEPTED' }, { token: order.restaurantToken });
    expect(blocked.status).toBe(402);
    expect(blocked.body.error.code).toBe('PAYMENT_REQUIRED');
    expect(blocked.body.error.details.payment_status).toBe('PENDING');

    const paid = await api.post(`/api/payments/${order.orderId}/mock-pay`, {}, { token: order.customerToken });
    expect(paid.status).toBe(200);
    expect(paid.body.payment_status).toBe('PAID');

    const afterPay = await api.get(`/api/orders/${order.orderId}`, { token: order.customerToken });
    expect(afterPay.body.payment_status).toBe('PAID');
    expect(afterPay.body.status).toBe('ACCEPTED'); // auto-accept after payment

    const advance = await api.post(`/api/orders/${order.orderId}/status`, { status: 'READY' }, { token: order.restaurantToken });
    expect(advance.status).toBe(200);

    const replay = await api.post(`/api/payments/${order.orderId}/mock-pay`, {}, { token: order.customerToken });
    expect(replay.body.duplicate).toBe(true);
  });

  it('applies cancellation rules per role', async () => {
    const customerOrder = await realOrder();
    const cancelled = await api.post(`/api/orders/${customerOrder.orderId}/cancel`, { reason: 'changed my mind' }, { token: customerOrder.customerToken });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect(cancelled.body.cancel_reason).toBe('changed my mind');

    const lateCancel = await realOrder();
    await api.post(`/api/payments/${lateCancel.orderId}/mock-pay`, {}, { token: lateCancel.customerToken });
    await api.post(`/api/orders/${lateCancel.orderId}/status`, { status: 'READY' }, { token: lateCancel.restaurantToken });
    const customerTooLate = await api.post(`/api/orders/${lateCancel.orderId}/cancel`, {}, { token: lateCancel.customerToken });
    expect(customerTooLate.status).toBe(403);

    const restaurantCancel = await api.post(`/api/orders/${lateCancel.orderId}/cancel`, { reason: 'out of stock' }, { token: lateCancel.restaurantToken });
    expect(restaurantCancel.status).toBe(200);

    const adminOrder = await realOrder();
    await api.post(`/api/payments/${adminOrder.orderId}/mock-pay`, {}, { token: adminOrder.customerToken });
    await api.post(`/api/orders/${adminOrder.orderId}/status`, { status: 'READY' }, { token: adminOrder.restaurantToken });
    const riderAccept = await api.get(`/api/riders/${adminOrder.riderId}/offers`, { token: adminOrder.riderToken });
    const offer = riderAccept.body.offers?.[0];
    if (offer) {
      await api.post(`/api/riders/${adminOrder.riderId}/offers/${offer.offer_id}/accept`, {}, { token: adminOrder.riderToken });
      await api.post(`/api/orders/${adminOrder.orderId}/status`, { status: 'PICKED_UP' }, { token: adminOrder.riderToken });
      const admin = await createAdmin(harness);
      const adminCancel = await api.post(`/api/orders/${adminOrder.orderId}/cancel`, { reason: 'customer unreachable' }, { token: admin.token });
      expect(adminCancel.status).toBe(200);
    }
  });

  it('prevents an unassigned rider from picking an order up', async () => {
    const actors = await seedActors(api, { riders: 2, restaurants: 1, customers: 1 });
    const created = await api.post(
      '/api/orders',
      { restaurant_id: actors.restaurants[0].id, total: 5000 },
      { token: actors.customers[0].token, headers: { 'idempotency-key': `pickup-${Math.random()}` } },
    );
    await api.post(`/api/orders/${created.body.id}/status`, { status: 'ACCEPTED' }, { token: actors.restaurants[0].token });
    await api.post(`/api/orders/${created.body.id}/status`, { status: 'READY' }, { token: actors.restaurants[0].token });

    const stranger = await api.post(
      `/api/orders/${created.body.id}/status`,
      { status: 'PICKED_UP' },
      { token: actors.riders[1].token },
    );
    expect(stranger.status).toBe(403);
    expect(stranger.body.error.code).toBe('NOT_ASSIGNED_RIDER');
  });

  it('does not leak orders across customers', async () => {
    const a = await seedActors(api, { riders: 1, restaurants: 1, customers: 1 });
    const b = await seedActors(api, { riders: 0, restaurants: 0, customers: 1 });
    const order = await api.post(
      '/api/orders',
      { restaurant_id: a.restaurants[0].id, total: 1000 },
      { token: a.customers[0].token, headers: { 'idempotency-key': `leak-${Math.random()}` } },
    );
    // eval actors may read anything for harness convenience, so use real accounts
    const other = await register(api, 'customer');
    const denied = await api.get(`/api/orders/${order.body.id}`, { token: other.token });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('ORDER_ACCESS_DENIED');
    void b;
  });
});
