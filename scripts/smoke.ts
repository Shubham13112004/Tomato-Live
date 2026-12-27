/**
 * End-to-end smoke test against a running server (real HTTP, real SSE).
 *
 *   npm run smoke                      # against http://127.0.0.1:8080
 *   BASE_URL=https://your.app npm run smoke
 *
 * Covers: eval actors → idempotent order creation → forged/replayed/valid
 * payment webhooks → state machine → dispatch offer → accept → location ping →
 * SSE tracking → grounded support answer → delivery.
 */
import { createHmac, randomUUID } from 'node:crypto';

const BASE = (process.env.BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NEAR = { lat: 19.076, lng: 72.8777 };

let passed = 0;
let failed = 0;
const results: { name: string; ok: boolean; detail?: string }[] = [];

function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, detail });
  if (ok) {
    passed += 1;
    console.log(`  \u001b[32m✓\u001b[0m ${name}${detail ? ` \u001b[90m(${detail})\u001b[0m` : ''}`);
  } else {
    failed += 1;
    console.log(`  \u001b[31m✗\u001b[0m ${name}${detail ? ` \u001b[90m(${detail})\u001b[0m` : ''}`);
  }
}

interface ApiResponse<T = any> {
  status: number;
  body: T;
}

async function api<T = any>(
  path: string,
  options: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {},
): Promise<ApiResponse<T>> {
  const res = await fetch(`${BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

function sign(body: string, at = Date.now()): string {
  const t = Math.floor(at / 1000);
  return `t=${t},v1=${createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex')}`;
}

/** Flip the last hex character so the signature is well-formed but wrong. */
function forge(signature: string): string {
  const last = signature.slice(-1);
  return signature.slice(0, -1) + (last === 'a' ? 'b' : 'a');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  console.log(`\nTomato Live smoke test → ${BASE}\n`);

  const health = await api('/health');
  check('service is up', health.status === 200 && health.body?.status === 'ok', `v${health.body?.version ?? '?'}`);

  const healthDeep = await api('/api/health');
  check('database is healthy', healthDeep.status === 200 && healthDeep.body?.database?.healthy === true, healthDeep.body?.database?.driver);

  const docs = await fetch(`${BASE}/docs`);
  check('OpenAPI docs served at /docs', docs.status === 200);

  const spec = await api('/docs/json');
  check('OpenAPI spec is valid JSON', spec.status === 200 && typeof spec.body === 'object' && Boolean(spec.body?.openapi));

  // ---------------------------------------------------------------- actors --
  const actors = await api('/api/eval/actors', {
    method: 'POST',
    body: { riders: 3, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 },
  });
  check('POST /api/eval/actors', actors.status === 200 && Array.isArray(actors.body?.riders), `${actors.body?.riders?.length ?? 0} riders`);
  let rider = actors.body.riders[0];
  let rider2 = actors.body.riders[1];
  const restaurant = actors.body.restaurants[0];
  const customer = actors.body.customers[0];
  check('eval actors carry tokens', Boolean(rider?.token && restaurant?.token && customer?.token));
  check('eval rider honours rider_capacity', rider?.capacity === 2);

  // ----------------------------------------------------------------- order --
  const idempotencyKey = randomUUID();
  const orderBody = {
    restaurant_id: restaurant.id,
    items: [{ name: 'Paneer tikka', qty: 2, price: 18000 }],
    total: 36000,
  };
  const created = await api('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'idempotency-key': idempotencyKey },
    body: orderBody,
  });
  check('POST /api/orders', created.status === 201 && Boolean(created.body?.id), created.body?.id);
  check('order JSON has id/status/total', created.body?.status === 'PLACED' && created.body?.total === 36000);
  const orderId: string = created.body?.id ?? created.body?.order?.id;

  const replayed = await api('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'idempotency-key': idempotencyKey },
    body: orderBody,
  });
  check('idempotent replay returns the same order', replayed.body?.id === orderId, `${replayed.status}`);

  const reuse = await api('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'idempotency-key': idempotencyKey },
    body: { ...orderBody, total: 99999 },
  });
  check('idempotency key reuse with new body is rejected', reuse.status === 422, `status ${reuse.status}`);

  const unauth = await api('/api/orders', { method: 'POST', body: orderBody });
  check('unauthenticated order creation is rejected', unauth.status === 401);
  check('consistent error envelope', Boolean(unauth.body?.error?.code && unauth.body?.error?.message && unauth.body?.request_id));

  const badTransition = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'DELIVERED' },
  });
  check('illegal transition PLACED→DELIVERED rejected', badTransition.status === 409, badTransition.body?.error?.code);

  const wrongRole = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: rider.token,
    body: { status: 'ACCEPTED' },
  });
  check('rider cannot accept an order on behalf of the restaurant', wrongRole.status === 403);

  // --------------------------------------------------------------- payment --
  const forgedBody = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 36000 } });
  const forged = await api('/api/payments/webhook', {
    method: 'POST',
    body: JSON.parse(forgedBody),
    headers: { 'x-signature': forge(sign(forgedBody)) },
  });
  check('forged webhook signature rejected', forged.status === 401, forged.body?.error?.code);

  const staleTs = Date.now() - 3_600_000;
  const stale = await api('/api/payments/webhook', {
    method: 'POST',
    body: JSON.parse(forgedBody),
    headers: { 'x-signature': sign(forgedBody, staleTs) },
  });
  check('stale webhook timestamp rejected', stale.status === 401, stale.body?.error?.code);

  const eventId = `evt_${randomUUID()}`;
  const goodBody = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount: 36000 } });
  const paid = await api('/api/payments/webhook', {
    method: 'POST',
    body: JSON.parse(goodBody),
    headers: { 'x-signature': sign(goodBody) },
  });
  check('valid webhook accepted', paid.status === 200 && paid.body?.payment_status === 'PAID', paid.body?.order?.status);
  check('payment auto-accepts the order', paid.body?.order?.status === 'ACCEPTED');

  const replayHook = await api('/api/payments/webhook', {
    method: 'POST',
    body: JSON.parse(goodBody),
    headers: { 'x-signature': sign(goodBody) },
  });
  check('replayed webhook is idempotent', replayHook.status === 200 && replayHook.body?.duplicate === true);

  // ------------------------------------------------------------- lifecycle --
  const ready = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'READY' },
  });
  check('restaurant marks the order READY', ready.status === 200 && ready.body?.status === 'READY');

  // -------------------------------------------------------------- dispatch --
  // Park the freshly created riders *at* the restaurant so they are unambiguously
  // the nearest available riders (rider positions are jittered on creation), and
  // exercise the location endpoint at the same time.
  const detail = await api<{ restaurant?: { lat?: number; lng?: number } }>(`/api/orders/${orderId}`, {
    token: customer.token,
  });
  const origin = { lat: detail.body?.restaurant?.lat ?? NEAR.lat, lng: detail.body?.restaurant?.lng ?? NEAR.lng };
  let pinged = 0;
  for (const [index, candidate] of actors.body.riders.entries()) {
    const ping = await api(`/api/riders/${candidate.id}/location`, {
      method: 'POST',
      token: candidate.token,
      body: { lat: origin.lat + index * 0.00002, lng: origin.lng + index * 0.00002, speed_mps: 0 },
    });
    if (ping.status === 200) pinged += 1;
  }
  check('riders publish their location', pinged === actors.body.riders.length, `${pinged} pings`);
  await sleep(300);

  // The winner is not necessarily riders[0]: poll every rider's offer list and
  // find the one holding our order.
  let offer: { offer_id: string; order_id: string } | undefined;
  let holder: (typeof actors.body.riders)[number] | undefined;
  const listed = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
  check('GET /api/riders/:id/offers shape', listed.status === 200 && Array.isArray(listed.body?.offers));

  for (let attempt = 0; attempt < 40 && !offer; attempt += 1) {
    for (const candidate of actors.body.riders) {
      const res = await api<{ offers: { offer_id: string; order_id: string }[] }>(`/api/riders/${candidate.id}/offers`, {
        token: candidate.token,
      });
      const match = res.body?.offers?.find((item) => item.order_id === orderId);
      if (match) {
        offer = match;
        holder = candidate;
        break;
      }
    }
    if (!offer) await sleep(250);
  }
  check('nearest rider receives an offer within 10 s', Boolean(offer), offer ? `${offer.offer_id} → ${holder?.id}` : undefined);

  if (offer && holder) {
    rider2 = actors.body.riders.find((candidate) => candidate.id !== holder!.id) ?? rider2;
    rider = holder;
  }

  // SSE first, so we can assert a realtime stream before the status changes.
  const sseEvents: string[] = [];
  const controller = new AbortController();
  const streamPromise = (async () => {
    const res = await fetch(`${BASE}/api/orders/${orderId}/track?token=${encodeURIComponent(customer.token)}`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';
        for (const chunk of chunks) {
          const match = chunk.match(/^event: (.+)$/m);
          if (match) sseEvents.push(match[1].trim());
        }
        if (sseEvents.includes('rider_location') && sseEvents.includes('status')) break;
      }
    } catch {
      // aborted
    }
  })();

  await sleep(600);
  check('SSE stream sends a snapshot', sseEvents.includes('snapshot'), sseEvents.slice(0, 3).join(','));

  if (!offer) {
    console.log('\nDispatch failed – aborting remaining checks.');
    controller.abort();
    await streamPromise.catch(() => undefined);
    finish();
    return;
  }

  const accepted = await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    method: 'POST',
    token: rider.token,
  });
  check('rider accepts the offer', accepted.status === 200 && accepted.body?.rider_id === rider.id, accepted.body?.status);

  const second = await api(`/api/riders/${rider2.id}/offers/${offer.offer_id}/accept`, {
    method: 'POST',
    token: rider2.token,
  });
  check('another rider cannot accept the same offer', second.status === 403 || second.status === 409, `status ${second.status}`);

  const ping = await api(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: rider.token,
    body: { lat: NEAR.lat + 0.004, lng: NEAR.lng + 0.003, speed_mps: 6.4, bearing: 40 },
  });
  check('rider location ping stored', ping.status === 200 && Boolean(ping.body?.geohash_cell), ping.body?.geohash_cell);

  const eta = await api(`/api/orders/${orderId}/eta`, { token: customer.token });
  check('ETA is computed from live position', eta.status === 200 && typeof eta.body?.eta?.eta_minutes === 'number', `${eta.body?.eta?.eta_minutes} min`);

  await sleep(800);
  check('SSE forwards rider_location events', sseEvents.includes('rider_location'), sseEvents.join(','));
  check('SSE forwards ETA updates', sseEvents.includes('eta'));

  // ---------------------------------------------------------------- support --
  const support = await api('/api/support/ask', {
    method: 'POST',
    token: customer.token,
    body: { message: 'where is my order?', order_id: orderId },
  });
  check('support answers from order data', support.status === 200 && support.body?.grounded === true && support.body?.status === 'READY');
  check('support lists the tools it used', Array.isArray(support.body?.tools_used) && support.body.tools_used.length > 0, (support.body?.tools_used ?? []).join(','));

  const late = await api('/api/support/ask', {
    method: 'POST',
    token: customer.token,
    body: { message: 'why is it late?', order_id: orderId },
  });
  check('support explains delay reasons', late.status === 200 && late.body?.intent === 'why_is_it_late');

  const unknown = await api('/api/support/ask', {
    method: 'POST',
    token: customer.token,
    body: { message: 'where is my order?', order_id: 'ord_does_not_exist' },
  });
  check('support never invents a status for unknown orders', unknown.status === 200 && unknown.body?.status === null && unknown.body?.grounded === false);

  // -------------------------------------------------------------- delivery --
  const picked = await api(`/api/orders/${orderId}/status`, { method: 'POST', token: rider.token, body: { status: 'PICKED_UP' } });
  check('assigned rider marks PICKED_UP', picked.status === 200 && picked.body?.status === 'PICKED_UP');

  const delivered = await api(`/api/orders/${orderId}/status`, { method: 'POST', token: rider.token, body: { status: 'DELIVERED' } });
  check('assigned rider marks DELIVERED', delivered.status === 200 && delivered.body?.status === 'DELIVERED');

  const finalOrder = await api(`/api/orders/${orderId}`, { token: customer.token });
  check('final order state is DELIVERED', finalOrder.body?.status === 'DELIVERED' && finalOrder.body?.payment_status === 'PAID');

  controller.abort();
  await streamPromise.catch(() => undefined);

  // ------------------------------------------------------------ eval reset --
  const login = await api('/api/auth/login', { method: 'POST', body: { email: 'admin@tomato.test', password: process.env.DEMO_PASSWORD ?? 'Password123!' } });
  check('documented admin login works', login.status === 200 && Boolean(login.body?.token));
  if (login.body?.token) {
    const metrics = await api('/api/ops/metrics', { token: login.body.token });
    check('ops metrics readable by admin', metrics.status === 200 && Boolean(metrics.body?.orders), `orders=${metrics.body?.orders?.total}`);
    const riderList = await api('/api/riders/available?lat=19.076&lng=72.8777', { token: login.body.token });
    check('nearest-rider query works', riderList.status === 200 && Array.isArray(riderList.body?.riders), `${riderList.body?.riders?.length} candidates`);
  }

  finish();
}

function finish(): void {
  console.log(`\n${failed === 0 ? '\u001b[32m' : '\u001b[31m'}${passed} passed, ${failed} failed\u001b[0m\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('\nsmoke test crashed:', error);
  process.exit(1);
});
