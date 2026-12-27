/**
 * Webhook security: forgery, replay, staleness, amount checks, idempotent processing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { createHarness, http, register, type TestHarness } from './helpers.js';

let harness: TestHarness;
let api: ReturnType<typeof http>;
const SECRET = 'whsec_aiopen_r2_test';

function signature(body: string, secret = SECRET, at = Date.now()): string {
  const t = Math.floor(at / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

async function realOrder(): Promise<{ orderId: string; customerToken: string; total: number }> {
  const customer = await register(api, 'customer');
  const restaurant = await register(api, 'restaurant');
  const res = await api.post(
    '/api/orders',
    { restaurant_id: restaurant.actor.restaurant_id, total: 44500 },
    { token: customer.token, headers: { 'idempotency-key': `pay-${randomUUID()}` } },
  );
  return { orderId: res.body.id, customerToken: customer.token, total: res.body.total };
}

function webhookBody(orderId: string, amount = 44500, eventId = `evt_${randomUUID()}`, type = 'payment.succeeded'): string {
  return JSON.stringify({ id: eventId, type, data: { order_id: orderId, amount } });
}

beforeAll(async () => {
  harness = await createHarness();
  api = http(harness.app);
});

afterAll(async () => {
  await harness.close();
});

describe('payment webhook', () => {
  it('accepts a correctly signed event and marks the order paid', async () => {
    const order = await realOrder();
    const body = webhookBody(order.orderId);
    const res = await api.post('/api/payments/webhook', JSON.parse(body), { headers: { 'x-signature': signature(body) } });
    expect(res.status).toBe(200);
    expect(res.body.payment_status).toBe('PAID');
    expect(res.body.duplicate).toBe(false);

    const fetched = await api.get(`/api/orders/${order.orderId}`, { token: order.customerToken });
    expect(fetched.body.payment_status).toBe('PAID');
  });

  it('rejects a forged signature', async () => {
    const order = await realOrder();
    const body = webhookBody(order.orderId);
    const valid = signature(body);
    const forged = `${valid.slice(0, -1)}${valid.endsWith('a') ? 'b' : 'a'}`;
    const res = await api.post('/api/payments/webhook', JSON.parse(body), { headers: { 'x-signature': forged } });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');

    const unknownSecret = await api.post('/api/payments/webhook', JSON.parse(body), {
      headers: { 'x-signature': signature(body, 'whsec_wrong_secret') },
    });
    expect(unknownSecret.status).toBe(401);
  });

  it('rejects a missing or malformed signature header', async () => {
    const order = await realOrder();
    const body = webhookBody(order.orderId);
    const missing = await api.post('/api/payments/webhook', JSON.parse(body));
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('MISSING_SIGNATURE');

    const malformed = await api.post('/api/payments/webhook', JSON.parse(body), {
      headers: { 'x-signature': 'garbage' },
    });
    expect(malformed.status).toBe(401);
    expect(malformed.body.error.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects a stale timestamp (replay window)', async () => {
    const order = await realOrder();
    const body = webhookBody(order.orderId);
    const old = signature(body, SECRET, Date.now() - 3_600_000);
    const res = await api.post('/api/payments/webhook', JSON.parse(body), { headers: { 'x-signature': old } });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE');
  });

  it('processes a replayed event exactly once', async () => {
    const order = await realOrder();
    const eventId = `evt_${randomUUID()}`;
    const body = webhookBody(order.orderId, 44500, eventId);

    const first = await api.post('/api/payments/webhook', JSON.parse(body), { headers: { 'x-signature': signature(body) } });
    expect(first.status).toBe(200);

    const second = await api.post('/api/payments/webhook', JSON.parse(body), { headers: { 'x-signature': signature(body) } });
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);

    const { rows } = await harness.ctx.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM payments WHERE order_id = $1`,
      [order.orderId],
    );
    expect(rows[0].count).toBe(1);
    const { rows: events } = await harness.ctx.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM webhook_events WHERE event_id = $1`,
      [eventId],
    );
    expect(events[0].count).toBe(1);
  });

  it('404s for an unknown order but still verifies the signature first', async () => {
    const body = webhookBody('ord_does_not_exist');
    const unsigned = await api.post('/api/payments/webhook', JSON.parse(body));
    expect(unsigned.status).toBe(401);

    const signed = await api.post('/api/payments/webhook', JSON.parse(body), { headers: { 'x-signature': signature(body) } });
    expect(signed.status).toBe(404);
    expect(signed.body.error.code).toBe('ORDER_NOT_FOUND');
  });

  it('acknowledges unhandled event types without side effects', async () => {
    const order = await realOrder();
    const body = webhookBody(order.orderId, 44500, `evt_${randomUUID()}`, 'payment.refunded');
    const res = await api.post('/api/payments/webhook', JSON.parse(body), { headers: { 'x-signature': signature(body) } });
    expect(res.status).toBe(200);
    expect(res.body.ignored).toBe(true);

    const fetched = await api.get(`/api/orders/${order.orderId}`, { token: order.customerToken });
    expect(fetched.body.payment_status).toBe('PENDING');
  });

  it('flags amount mismatches and rejects them in strict mode', async () => {
    const lenient = await realOrder();
    const lenientBody = webhookBody(lenient.orderId, 1);
    const accepted = await api.post('/api/payments/webhook', JSON.parse(lenientBody), {
      headers: { 'x-signature': signature(lenientBody) },
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.amount_matched).toBe(false);

    const strict = await createHarness({ config: { strictPaymentAmount: true } });
    try {
      const strictApi = http(strict.app);
      const customer = await register(strictApi, 'customer');
      const restaurant = await register(strictApi, 'restaurant');
      const created = await strictApi.post(
        '/api/orders',
        { restaurant_id: restaurant.actor.restaurant_id, total: 10000 },
        { token: customer.token, headers: { 'idempotency-key': `strict-${randomUUID()}` } },
      );
      const body = webhookBody(created.body.id, 999);
      const rejected = await strictApi.post('/api/payments/webhook', JSON.parse(body), {
        headers: { 'x-signature': signature(body) },
      });
      expect(rejected.status).toBe(422);
      expect(rejected.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH');
    } finally {
      await strict.close();
    }
  });

  it('exposes payment history for the order', async () => {
    const order = await realOrder();
    const body = webhookBody(order.orderId);
    await api.post('/api/payments/webhook', JSON.parse(body), { headers: { 'x-signature': signature(body) } });

    const history = await api.get(`/api/payments/${order.orderId}`, { token: order.customerToken });
    expect(history.status).toBe(200);
    expect(history.body.payment_status).toBe('PAID');
    expect(history.body.payments).toHaveLength(1);
    expect(history.body.payments[0].status).toBe('SUCCEEDED');
  });

  it('does not let a customer pay for somebody else’s order', async () => {
    const order = await realOrder();
    const stranger = await register(api, 'customer');
    const res = await api.post(`/api/payments/${order.orderId}/mock-pay`, {}, { token: stranger.token });
    expect([403, 409]).toContain(res.status);
  });
});
