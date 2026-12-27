/**
 * Load simulator (bonus G2).
 *
 * Creates synthetic actors through the same test hook the graders use, places
 * orders, moves riders, accepts offers and completes deliveries — then reports
 * the dispatch invariants:
 *
 *   * zero double assignment (one order ↔ one rider)
 *   * zero capacity violations (≤ rider_capacity orders per rider)
 *   * offer → accept latency
 *
 *   npm run simulate -- --riders 100 --orders 300 --base-url http://127.0.0.1:8080
 */
const args = new Map<string, string>(
  process.argv.slice(2).map((arg) => {
    const [key, value] = arg.replace(/^--/, '').split('=');
    return [key, value ?? 'true'];
  }),
);

const BASE = (args.get('base-url') ?? process.env.BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const RIDERS = Number(args.get('riders') ?? 100);
const ORDERS = Number(args.get('orders') ?? 300);
const RESTAURANTS = Number(args.get('restaurants') ?? 8);
const CUSTOMERS = Number(args.get('customers') ?? 25);
const CAPACITY = Number(args.get('capacity') ?? 2);
const PING_INTERVAL_MS = Number(args.get('ping-ms') ?? 5000);
const NEAR = { lat: Number(args.get('lat') ?? 19.076), lng: Number(args.get('lng') ?? 72.8777) };
const VERBOSE = args.has('verbose');

interface Rider { id: string; token: string; capacity: number }
interface Restaurant { id: string; token: string }
interface Customer { id: string; token: string }

interface OrderState {
  id: string;
  restaurantIndex: number;
  createdAt: number;
  readyAt?: number;
  offeredAt?: number;
  assignedAt?: number;
  riderId?: string;
  deliveredAt?: number;
  status: string;
  accepts: number;
}

const stats = {
  created: 0,
  ready: 0,
  offersSeen: 0,
  accepted: 0,
  rejected: 0,
  delivered: 0,
  doubleAssignments: 0,
  capacityViolations: 0,
  httpErrors: 0,
  pings: 0,
};
const assignmentLatencies: number[] = [];
const deliveryDurations: number[] = [];
const orders = new Map<string, OrderState>();
const riderLoad = new Map<string, number>();
const orderRider = new Map<string, string>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function api<T = any>(
  path: string,
  options: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T }> {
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
  if (res.status >= 500) stats.httpErrors += 1;
  return { status: res.status, body };
}

function log(event: string, detail: string): void {
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(`\u001b[90m${stamp}\u001b[0m \u001b[36m${event.padEnd(10)}\u001b[0m ${detail}`);
}

async function main(): Promise<void> {
  console.log(`
\u001b[1mTomato Live simulator\u001b[0m → ${BASE}
  riders=${RIDERS} orders=${ORDERS} restaurants=${RESTAURANTS} customers=${CUSTOMERS} capacity=${CAPACITY}
`);

  const startedAt = Date.now();
  const actors = await api<{ riders: Rider[]; restaurants: Restaurant[]; customers: Customer[] }>('/api/eval/actors', {
    method: 'POST',
    body: { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near: NEAR, rider_capacity: CAPACITY },
  });
  if (actors.status !== 200) throw new Error(`eval actors failed: ${actors.status} ${JSON.stringify(actors.body)}`);
  const riders = actors.body.riders;
  const restaurants = actors.body.restaurants;
  const customers = actors.body.customers;
  log('actors', `${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers ready`);

  // ---------------------------------------------------------------- orders --
  let orderIndex = 0;
  const createOrder = async (): Promise<OrderState | null> => {
    const customer = customers[orderIndex % customers.length];
    const restaurantIndex = orderIndex % restaurants.length;
    orderIndex += 1;
    const res = await api<{ id: string; status: string }>('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'idempotency-key': `sim-${startedAt}-${orderIndex}` },
      body: {
        restaurant_id: restaurants[restaurantIndex].id,
        items: [{ name: 'Sim thali', qty: 1, price: 22000 }],
        total: 22000,
      },
    });
    if (res.status !== 201) {
      log('error', `order create ${res.status}: ${JSON.stringify(res.body).slice(0, 160)}`);
      return null;
    }
    stats.created += 1;
    const state: OrderState = {
      id: res.body.id,
      restaurantIndex,
      createdAt: Date.now(),
      status: 'PLACED',
      accepts: 0,
    };
    orders.set(state.id, state);
    return state;
  };

  const advance = async (order: OrderState, status: 'ACCEPTED' | 'READY'): Promise<boolean> => {
    const res = await api(`/api/orders/${order.id}/status`, {
      method: 'POST',
      token: restaurants[order.restaurantIndex].token,
      body: { status },
    });
    if (res.status !== 200) {
      if (VERBOSE) log('error', `${status} ${order.id} → ${res.status} ${JSON.stringify(res.body).slice(0, 120)}`);
      return false;
    }
    order.status = status;
    return true;
  };

  log('orders', `creating ${ORDERS} orders…`);
  for (let i = 0; i < ORDERS; i += 1) {
    const order = await createOrder();
    if (!order) continue;
    if (await advance(order, 'ACCEPTED')) {
      if (await advance(order, 'READY')) {
        order.readyAt = Date.now();
        stats.ready += 1;
      }
    }
    if (i % 50 === 0 && i > 0) log('orders', `${i}/${ORDERS} placed and marked READY`);
  }
  log('orders', `${stats.ready} orders are READY and waiting for dispatch`);

  // ----------------------------------------------------------------- riders --
  let running = true;
  const positions = new Map<string, { lat: number; lng: number }>();
  for (const rider of riders) {
    positions.set(rider.id, { lat: NEAR.lat + (Math.random() - 0.5) * 0.02, lng: NEAR.lng + (Math.random() - 0.5) * 0.02 });
  }

  const pingLoop = async (rider: Rider): Promise<void> => {
    while (running) {
      const position = positions.get(rider.id)!;
      const target = [...orders.values()].find((order) => order.riderId === rider.id && order.status !== 'DELIVERED');
      let lat = position.lat;
      let lng = position.lng;
      if (target) {
        const detail = await api<{ delivery: { lat: number; lng: number } }>(`/api/orders/${target.id}`, { token: rider.token });
        const drop = detail.body?.delivery;
        if (drop) {
          const dLat = drop.lat - lat;
          const dLng = drop.lng - lng;
          lat += dLat * 0.25;
          lng += dLng * 0.25;
        }
      } else {
        lat += (Math.random() - 0.5) * 0.0015;
        lng += (Math.random() - 0.5) * 0.0015;
      }
      positions.set(rider.id, { lat, lng });
      const res = await api(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: { lat, lng, speed_mps: 6.4, bearing: Math.round(Math.random() * 360) },
      });
      if (res.status === 200) stats.pings += 1;
      await sleep(PING_INTERVAL_MS);
    }
  };

  const delivered = new Set<string>();
  const pickedAt = new Map<string, number>();

  /** Complete anything assigned to this rider (including dispatch-batched orders). */
  const completeAssignments = async (rider: Rider): Promise<void> => {
    const profile = await api<{ active_orders: { id: string; status: string }[]; offers?: unknown[] }>(
      `/api/riders/${rider.id}`,
      { token: rider.token },
    );
    const active = profile.body?.active_orders ?? [];
    if (active.length > rider.capacity) {
      stats.capacityViolations += 1;
      if (VERBOSE) log('violation', `${rider.id} holds ${active.length} orders (capacity ${rider.capacity})`);
    }
    for (const order of active) {
      if (order.status === 'READY') {
        const res = await api(`/api/orders/${order.id}/status`, {
          method: 'POST',
          token: rider.token,
          body: { status: 'PICKED_UP' },
        });
        if (res.status === 200) pickedAt.set(order.id, Date.now());
      } else if (order.status === 'PICKED_UP') {
        const picked = pickedAt.get(order.id) ?? Date.now() - 5000;
        if (Date.now() - picked < 1200) continue;
        const res = await api(`/api/orders/${order.id}/status`, {
          method: 'POST',
          token: rider.token,
          body: { status: 'DELIVERED' },
        });
        if (res.status === 200 && !delivered.has(order.id)) {
          delivered.add(order.id);
          stats.delivered += 1;
          const state = orders.get(order.id);
          if (state) {
            state.deliveredAt = Date.now();
            state.status = 'DELIVERED';
            deliveryDurations.push(state.deliveredAt - state.createdAt);
          }
        }
      }
    }
  };

  const offerLoop = async (rider: Rider): Promise<void> => {
    while (running) {
      const listed = await api<{ offers: { offer_id: string; order_id: string }[] }>(`/api/riders/${rider.id}/offers`, {
        token: rider.token,
      });
      for (const offer of listed.body?.offers ?? []) {
        const order = orders.get(offer.order_id);
        if (order) {
          order.offeredAt = order.offeredAt ?? Date.now();
          stats.offersSeen += 1;
        }
        const accepted = await api<{ rider_id?: string }>(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST',
          token: rider.token,
        });
        if (accepted.status === 200 && accepted.body?.rider_id === rider.id) {
          stats.accepted += 1;
          if (order) {
            order.accepts += 1;
            order.assignedAt = Date.now();
            order.riderId = rider.id;
            if (order.accepts > 1) stats.doubleAssignments += 1;
            if (order.offeredAt) assignmentLatencies.push(order.assignedAt - order.offeredAt);
            const previousRider = orderRider.get(order.id);
            if (previousRider && previousRider !== rider.id) stats.doubleAssignments += 1;
            orderRider.set(order.id, rider.id);
          }
        } else if (accepted.status === 409) {
          stats.rejected += 1;
        }
      }
      await completeAssignments(rider);
      await sleep(700);
    }
  };

  const loops: Promise<void>[] = [];
  for (const rider of riders) {
    loops.push(pingLoop(rider));
    loops.push(offerLoop(rider));
  }

  // -------------------------------------------------------------- progress --
  const progress = setInterval(() => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const active = [...orders.values()].filter((order) => !order.deliveredAt).length;
    log(
      'progress',
      `${elapsed}s  created=${stats.created} ready=${stats.ready} offers=${stats.offersSeen} accepted=${stats.accepted} delivered=${stats.delivered} open=${active}`,
    );
  }, 5000);

  const deadline = Date.now() + Number(args.get('max-duration-ms') ?? 180_000);
  while (Date.now() < deadline) {
    await sleep(1000);
    const pending = [...orders.values()].filter((order) => !order.deliveredAt);
    if (pending.length === 0) break;
  }

  running = false;
  clearInterval(progress);
  await Promise.all(loops.map((loop) => loop.catch(() => undefined)));

  // --------------------------------------------------------------- summary --
  const elapsed = Math.round((Date.now() - startedAt) / 1000);
  const pending = [...orders.values()].filter((order) => !order.deliveredAt);
  const avg = (values: number[]) => (values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : 0);
  const p95 = (values: number[]) => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]);
  };

  const lines = [
    ['duration', `${elapsed}s`],
    ['orders created', String(stats.created)],
    ['orders made READY', String(stats.ready)],
    ['offers observed', String(stats.offersSeen)],
    ['offers accepted', String(stats.accepted)],
    ['stale accepts rejected', String(stats.rejected)],
    ['orders delivered', String(stats.delivered)],
    ['still open', String(pending.length)],
    ['rider location pings', String(stats.pings)],
    ['assign latency avg', `${avg(assignmentLatencies)} ms`],
    ['assign latency p95', `${p95(assignmentLatencies)} ms`],
    ['delivery time avg', `${Math.round(avg(deliveryDurations) / 1000)} s`],
    ['DOUBLE ASSIGNMENTS', String(stats.doubleAssignments)],
    ['CAPACITY VIOLATIONS', String(stats.capacityViolations)],
    ['5xx responses', String(stats.httpErrors)],
  ];
  console.log('\n\u001b[1mResult\u001b[0m');
  for (const [key, value] of lines) console.log(`  ${key.padEnd(24)} ${value}`);

  const healthy = stats.doubleAssignments === 0 && stats.capacityViolations === 0;
  console.log(
    healthy
      ? '\n\u001b[32m✓ dispatch invariants held (no double assignment, no capacity overrun)\u001b[0m\n'
      : '\n\u001b[31m✗ invariants violated\u001b[0m\n',
  );
  process.exit(healthy ? 0 : 1);
}

main().catch((error) => {
  console.error('simulator crashed:', error);
  process.exit(1);
});
