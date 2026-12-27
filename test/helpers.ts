/**
 * Test harness.
 *
 * Each test file builds one app on an in-memory PGlite database and drives it
 * through `app.inject()` (no ports), with the real queue workers running so
 * dispatch happens asynchronously exactly like production.
 */
import type { FastifyInstance } from 'fastify';
import { buildApp, startWorkers, type AppContext } from '../src/app.js';
import type { Config } from '../src/config.js';

export interface TestHarness {
  app: FastifyInstance;
  ctx: AppContext;
  close: () => Promise<void>;
}

export interface TestOptions {
  config?: Partial<Config>;
}

const BASE_CONFIG: Partial<Config> = {
  env: 'test',
  isProd: false,
  logLevel: 'silent',
  evalMode: true,
  seedDemo: false,
  paymentGate: 'accept',
  rateLimitEnabled: false,
  pgliteDir: 'memory',
  jwtSecret: 'test-secret-test-secret-test-secret',
  webhookSecret: 'whsec_aiopen_r2_test',
  offerTtlSeconds: 30,
  riderSilenceSeconds: 60,
  dispatchRadiusM: 5000,
  dispatchMaxRadiusM: 12000,
  dispatchRetryMs: 300,
  batchEnabled: false,
  surgeEnabled: false,
  workerConcurrency: 8,
  autoAcceptAfterPayment: true,
  strictPaymentAmount: false,
};

export async function createHarness(options: TestOptions = {}): Promise<TestHarness> {
  const { app, ctx } = await buildApp({
    config: { ...BASE_CONFIG, ...(options.config ?? {}) },
    logger: false,
    seed: false,
  });
  const stopWorkers = await startWorkers(ctx, app);
  await app.ready();
  return {
    app,
    ctx,
    close: async () => {
      await stopWorkers();
      await app.close();
      await ctx.db.close();
    },
  };
}

export interface HttpResult<T = any> {
  status: number;
  body: T;
  headers: Record<string, unknown>;
}

export function http(app: FastifyInstance) {
  return {
    async get<T = any>(url: string, opts: { token?: string; headers?: Record<string, string> } = {}): Promise<HttpResult<T>> {
      const res = await app.inject({
        method: 'GET',
        url,
        headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.headers ?? {}) },
      });
      return { status: res.statusCode, body: parse<T>(res.body), headers: res.headers };
    },
    async post<T = any>(
      url: string,
      body?: unknown,
      opts: { token?: string; headers?: Record<string, string> } = {},
    ): Promise<HttpResult<T>> {
      const res = await app.inject({
        method: 'POST',
        url,
        payload: body as never,
        headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.headers ?? {}) },
      });
      return { status: res.statusCode, body: parse<T>(res.body), headers: res.headers };
    },
  };
}

function parse<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface EvalActors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

export async function seedActors(
  api: ReturnType<typeof http>,
  spec: { riders?: number; restaurants?: number; customers?: number; capacity?: number } = {},
): Promise<EvalActors> {
  const res = await api.post<EvalActors>('/api/eval/actors', {
    riders: spec.riders ?? 3,
    restaurants: spec.restaurants ?? 1,
    customers: spec.customers ?? 1,
    rider_capacity: spec.capacity ?? 2,
    near: { lat: 19.076, lng: 72.8777 },
  });
  if (res.status !== 200) throw new Error(`failed to seed actors: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createOrder(
  api: ReturnType<typeof http>,
  customerToken: string,
  restaurantId: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; status: string; total: number; rider_id: string | null }> {
  const res = await api.post(
    '/api/orders',
    {
      restaurant_id: restaurantId,
      items: [{ name: 'Test dish', qty: 1, price: 25000 }],
      total: 25000,
      ...overrides,
    },
    { token: customerToken, headers: { 'idempotency-key': `test-${Math.random().toString(36).slice(2)}` } },
  );
  if (res.status !== 201) throw new Error(`failed to create order: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** Drive a fresh order all the way to READY (bypassing payment via eval exemption). */
export async function readyOrder(
  api: ReturnType<typeof http>,
  actors: EvalActors,
  customerIndex = 0,
  restaurantIndex = 0,
): Promise<{ id: string; total: number }> {
  const order = await createOrder(
    api,
    actors.customers[customerIndex].token,
    actors.restaurants[restaurantIndex].id,
  );
  const accepted = await api.post(
    `/api/orders/${order.id}/status`,
    { status: 'ACCEPTED' },
    { token: actors.restaurants[restaurantIndex].token },
  );
  if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  const ready = await api.post(
    `/api/orders/${order.id}/status`,
    { status: 'READY' },
    { token: actors.restaurants[restaurantIndex].token },
  );
  if (ready.status !== 200) throw new Error(`ready failed: ${ready.status} ${JSON.stringify(ready.body)}`);
  return { id: order.id, total: order.total };
}

export interface OfferView {
  offer_id: string;
  order_id: string;
  expires_in_seconds: number;
}

export async function offersFor(
  api: ReturnType<typeof http>,
  riderToken: string,
  riderId: string,
): Promise<OfferView[]> {
  const res = await api.get<{ offers: OfferView[] }>(`/api/riders/${riderId}/offers`, { token: riderToken });
  return res.body?.offers ?? [];
}

/** Poll every rider until one receives an offer. Returns the matching rider. */
export async function waitForOffer(
  api: ReturnType<typeof http>,
  riders: { id: string; token: string }[],
  options: { timeoutMs?: number; orderId?: string } = {},
): Promise<{ rider: { id: string; token: string }; offer: OfferView } | null> {
  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  while (Date.now() < deadline) {
    for (const rider of riders) {
      const offers = await offersFor(api, rider.token, rider.id);
      const match = options.orderId ? offers.find((offer) => offer.order_id === options.orderId) : offers[0];
      if (match) return { rider, offer: match };
    }
    await sleep(50);
  }
  return null;
}

/** Creates an admin actor directly in the database and returns a signed JWT. */
export async function createAdmin(harness: TestHarness, name = 'Test Admin'): Promise<{ actorId: string; token: string }> {
  const { newId } = await import('../src/lib/ids.js');
  const { signToken } = await import('../src/app.js');
  const actorId = newId('act');
  await harness.ctx.db.query(
    `INSERT INTO actors (id, role, name, email, password_hash, is_eval, created_at)
     VALUES ($1,'admin',$2,$3,NULL,0,$4)`,
    [actorId, name, `admin.${actorId}@tomato.test`, Date.now()],
  );
  const token = signToken(harness.app, harness.ctx.config, {
    actorId,
    role: 'admin',
    name,
    isEval: false,
  });
  return { actorId, token };
}

/** Registers a real (non-eval) account and returns its token + profile ids. */
export async function register(
  api: ReturnType<typeof http>,
  role: 'customer' | 'restaurant' | 'rider',
  overrides: Record<string, unknown> = {},
): Promise<{ token: string; actor: Record<string, any> }> {
  const res = await api.post('/api/auth/register', {
    role,
    name: `Test ${role}`,
    email: `${role}.${Math.random().toString(36).slice(2, 10)}@example.com`,
    password: 'SuperSecret123!',
    lat: 19.076,
    lng: 72.8777,
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.token, actor: res.body.actor };
}

/**
 * Test isolation: parks every known rider (offline), voids open offers and
 * frees assigned-not-picked orders so a test only competes with the actors it
 * creates itself.
 */
export async function resetRiderPool(harness: TestHarness): Promise<void> {
  const db = harness.ctx.db;
  const now = Date.now();
  await db.query(
    `UPDATE offers SET status = 'REVOKED', responded_at = $1, reason = 'test_reset' WHERE status = 'OFFERED'`,
    [now],
  );
  await db.query(`UPDATE riders SET status = 'OFFLINE'`);
  await db.query(`UPDATE orders SET rider_id = NULL, assigned_at = NULL WHERE status IN ('READY','PICKED_UP')`);
}
