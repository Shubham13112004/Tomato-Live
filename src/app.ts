/**
 * Application assembly: config → database → services → plugins → routes.
 *
 * `buildApp()` is pure (no listening, no timers) so tests can drive it with
 * `app.inject()`. `startWorkers()` starts the queue consumers and the sweepers;
 * `src/index.ts` wires both together for a real deployment.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';

import { loadConfig, type Config } from './config.js';
import { createDb, type Db } from './db/index.js';
import { AppError } from './lib/errors.js';
import { EventBus } from './services/events.js';
import { JobQueue } from './workers/queue.js';
import { LocationService } from './services/locations.js';
import { OrderService } from './services/orders.js';
import { DispatchService } from './services/dispatch.js';
import { PaymentService } from './services/payments.js';
import { TrackingService } from './services/tracking.js';
import { SupportService } from './services/support.js';
import { MetricsService } from './services/metrics.js';
import { RateLimiter } from './services/rateLimit.js';
import { seedDemo } from './services/seed.js';

import { healthRoutes } from './routes/health.js';
import { authRoutes } from './routes/auth.js';
import { orderRoutes } from './routes/orders.js';
import { riderRoutes } from './routes/riders.js';
import { paymentRoutes } from './routes/payments.js';
import { supportRoutes } from './routes/support.js';
import { opsRoutes } from './routes/ops.js';
import { evalRoutes } from './routes/eval.js';
import { wsRoutes } from './routes/ws.js';
import { demoRoutes } from './routes/demo.js';
import type { AuthContext } from './domain/types.js';

export interface AppContext {
  config: Config;
  db: Db;
  bus: EventBus;
  queue: JobQueue;
  locations: LocationService;
  orders: OrderService;
  dispatch: DispatchService;
  payments: PaymentService;
  tracking: TrackingService;
  support: SupportService;
  metrics: MetricsService;
  rateLimiter: RateLimiter;
  startedAt: number;
}

export interface BuildOptions {
  config?: Partial<Config>;
  db?: Db;
  logger?: boolean;
  seed?: boolean;
}

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
}

const OPENAPI = {
  openapi: {
    openapi: '3.0.3' as const,
    info: {
      title: 'Tomato Live – order dispatch & live tracking API',
      description: [
        'Backend for a food delivery marketplace: order API, async dispatch worker,',
        'rider location ingestion, realtime tracking (SSE + WebSocket), signed payment',
        'webhooks and a grounded AI support agent.',
        '',
        '**Auth**: `POST /api/auth/login` (or `/api/eval/actors` in eval mode) returns a JWT;',
        'send it as `Authorization: Bearer <token>`. SSE also accepts `?token=<jwt>`.',
        '',
        '**Errors**: every failure returns `{ error: { code, message, status, details, request_id }, code, message }`.',
      ].join('\n'),
      version: '1.0.0',
    },
    servers: [{ url: '/', description: 'This deployment' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http' as const, scheme: 'bearer', bearerFormat: 'JWT' },
      },
    },
    tags: [
      { name: 'auth', description: 'Registration, login, profile' },
      { name: 'orders', description: 'Order creation, state machine, tracking' },
      { name: 'riders', description: 'Location pings, offers, assignment' },
      { name: 'payments', description: 'Signed webhooks + mock provider' },
      { name: 'support', description: 'Grounded AI support + delay classification' },
      { name: 'ops', description: 'Metrics, dispatch visibility, sweeps' },
      { name: 'eval', description: 'Test harness hooks (eval mode only)' },
      { name: 'health', description: 'Liveness and readiness' },
    ],
  },
};

export async function buildApp(options: BuildOptions = {}): Promise<BuiltApp> {
  const config: Config = { ...loadConfig(), ...(options.config ?? {}) };
  const db = options.db ?? (await createDb(config));

  const loggerOption = options.logger === false
    ? false
    : {
        level: config.logLevel,
        redact: ['req.headers.authorization', 'req.headers["x-signature"]'],
        transport: undefined,
      };

  const app = Fastify({
    logger: loggerOption,
    trustProxy: true,
    bodyLimit: 1_048_576,
    // keep logs about lifecycle + failures, not one line per request
    disableRequestLogging: true,
    genReqId: (request) => {
      const header = request.headers['x-request-id'];
      return typeof header === 'string' && header ? header : `req_${Math.random().toString(36).slice(2, 12)}`;
    },
  });

  const bus = new EventBus();
  const queue = new JobQueue(db, app.log, { concurrency: config.workerConcurrency, pollMs: 75 });
  const locations = new LocationService({ db, config, bus });
  const orders = new OrderService({ db, config, bus, queue });
  const dispatch = new DispatchService({ db, config, bus, queue, locations, log: app.log });
  const payments = new PaymentService({ db, config, bus, orders, log: app.log });
  const tracking = new TrackingService({ db, config, bus, orders, log: app.log });
  const support = new SupportService({ db, config, orders, log: app.log });
  const rateLimiter = new RateLimiter(config.rateLimitEnabled);
  const metrics = new MetricsService({
    db,
    config,
    bus,
    queue,
    dispatch,
    payments,
    tracking,
    locations,
    rateLimiter,
    startedAt: Date.now(),
  });

  const ctx: AppContext = {
    config,
    db,
    bus,
    queue,
    locations,
    orders,
    dispatch,
    payments,
    tracking,
    support,
    metrics,
    rateLimiter,
    startedAt: Date.now(),
  };

  app.decorate('ctx', ctx);

  // --- plugins -------------------------------------------------------------
  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Signature', 'X-Request-Id', 'X-Access-Token'],
    exposedHeaders: ['X-Request-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'Retry-After', 'Idempotent-Replay'],
  });

  await app.register(jwt, {
    secret: config.jwtSecret,
    sign: { expiresIn: config.jwtTtlSeconds },
  });

  await app.register(swagger, OPENAPI);
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true, displayRequestDuration: true },
    staticCSP: false,
    transformSpecificationClone: true,
  });

  await app.register(websocket, { options: { maxPayload: 65_536 } });

  // Preserve the raw body for webhook signature verification while still
  // parsing JSON for every other route.
  app.addContentTypeParser(
    ['application/json', 'application/*+json'],
    { parseAs: 'string' },
    (request, body, done) => {
      (request as { rawBody?: string }).rawBody = body as string;
      if (!body || (typeof body === 'string' && body.trim() === '')) {
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(body as string));
      } catch (error) {
        done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON'), undefined);
      }
    },
  );
  app.addContentTypeParser('*', { parseAs: 'string' }, (request, body, done) => {
    const raw = body as string;
    (request as { rawBody?: string }).rawBody = raw;
    if (!raw || raw.trim() === '') {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch {
      done(new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected a JSON body with Content-Type: application/json'), undefined);
    }
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Request-Id', request.id);
    return payload;
  });

  // --- error handling -------------------------------------------------------
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
        status: 404,
        details: { path: request.url, method: request.method },
        request_id: request.id,
      },
      code: 'NOT_FOUND',
      message: `Route ${request.method} ${request.url} not found`,
      request_id: request.id,
    });
  });

  app.setErrorHandler((error, request, reply) => {
    const requestId = request.id;
    if (error instanceof AppError) {
      const body = {
        error: {
          code: error.code,
          message: error.message,
          status: error.statusCode,
          details: error.details ?? null,
          request_id: requestId,
        },
        code: error.code,
        message: error.message,
        request_id: requestId,
      };
      reply.code(error.statusCode).send(body);
      return;
    }
    const fastifyError = error as { validation?: unknown; statusCode?: number; code?: string; message?: string };
    if (fastifyError.validation) {
      const first = (fastifyError.validation as { instancePath?: string; message?: string; params?: Record<string, unknown> }[])[0];
      const field =
        (first?.params?.missingProperty as string | undefined) ??
        (first?.instancePath ? first.instancePath.replace(/^\//, '').replace(/\//g, '.') : undefined);
      reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: fastifyError.message ?? 'Request validation failed',
          status: 400,
          details: { field, validation: fastifyError.validation },
          request_id: requestId,
        },
        code: 'VALIDATION_ERROR',
        message: fastifyError.message ?? 'Request validation failed',
        request_id: requestId,
      });
      return;
    }
    if (fastifyError.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || fastifyError.statusCode === 415) {
      reply.code(415).send({
        error: {
          code: 'UNSUPPORTED_MEDIA_TYPE',
          message: fastifyError.message ?? 'Unsupported content type',
          status: 415,
          details: null,
          request_id: requestId,
        },
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: fastifyError.message ?? 'Unsupported content type',
        request_id: requestId,
      });
      return;
    }
    const statusCode = fastifyError.statusCode && fastifyError.statusCode < 500 ? fastifyError.statusCode : 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, 'unhandled error');
    }
    reply.code(statusCode).send({
      error: {
        code: statusCode >= 500 ? 'INTERNAL_ERROR' : fastifyError.code ?? 'REQUEST_ERROR',
        message: statusCode >= 500 ? 'Internal server error' : fastifyError.message ?? 'Request failed',
        status: statusCode,
        details: null,
        request_id: requestId,
      },
      code: statusCode >= 500 ? 'INTERNAL_ERROR' : fastifyError.code ?? 'REQUEST_ERROR',
      message: statusCode >= 500 ? 'Internal server error' : fastifyError.message ?? 'Request failed',
      request_id: requestId,
    });
  });

  // --- routes --------------------------------------------------------------
  await app.register(async (instance) => {
    await healthRoutes(instance, ctx);
    await authRoutes(instance, ctx);
    await orderRoutes(instance, ctx);
    await riderRoutes(instance, ctx);
    await paymentRoutes(instance, ctx);
    await supportRoutes(instance, ctx);
    await opsRoutes(instance, ctx);
    await evalRoutes(instance, ctx);
    await wsRoutes(instance, ctx);
    await demoRoutes(instance, ctx);
  });

  if (options.seed !== false && config.seedDemo) {
    await seedDemo(db, config, app.log);
  }

  return { app, ctx };
}

/** Starts queue consumers and periodic sweepers. Returns a stop() handle. */
export async function startWorkers(ctx: AppContext, app: FastifyInstance): Promise<() => Promise<void>> {
  ctx.dispatch.register(ctx.queue);
  ctx.queue.register('job.noop', async () => undefined);
  await ctx.queue.start();

  const sweepTimer = setInterval(() => {
    void ctx.dispatch
      .sweep()
      .then((result) => {
        if (result.offline || result.expired || result.reclaimed || result.unassigned) {
          app.log.info(result, 'dispatch sweep');
        }
      })
      .catch((error: unknown) => {
        app.log.error({ error: error instanceof Error ? error.message : String(error) }, 'sweep failed');
      });
  }, 3_000);
  sweepTimer.unref?.();

  const pruneTimer = setInterval(() => {
    void ctx.locations.pruneTracks().catch(() => undefined);
  }, 300_000);
  pruneTimer.unref?.();

  return async () => {
    clearInterval(sweepTimer);
    clearInterval(pruneTimer);
    await ctx.queue.stop();
    ctx.rateLimiter.stop();
  };
}

/** Sign a JWT for an authenticated actor. */
export function signToken(app: FastifyInstance, config: Config, auth: AuthContext): string {
  return app.jwt.sign(
    {
      sub: auth.actorId,
      role: auth.role,
      name: auth.name,
      customer_id: auth.customerId,
      restaurant_id: auth.restaurantId,
      rider_id: auth.riderId,
      is_eval: auth.isEval,
    },
    { expiresIn: config.jwtTtlSeconds },
  );
}
