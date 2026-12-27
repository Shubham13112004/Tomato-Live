import type { FastifyInstance } from 'fastify';
import { signToken } from '../app.js';
import { makeAuthenticate } from '../http/auth.js';
import { rateLimit } from '../http/rateLimit.js';
import { badRequest, forbidden, notFound, validationError } from '../lib/errors.js';
import { asBag, oneOf, optionalNumber, optionalString, pick, requiredString } from '../lib/validate.js';
import {
  authenticateCredentials,
  createActor,
  loadProfile,
  profileToApi,
  profileToAuth,
} from '../services/accounts.js';
import { q1 } from '../db/index.js';
import type { AppContext } from '../app.js';
import type { ActorRole, ActorRow } from '../domain/types.js';

const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;

export async function authRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const authenticate = makeAuthenticate(app);

  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Register a customer, restaurant or rider',
        body: { type: 'object', additionalProperties: true },
      },
      preHandler: rateLimit(ctx, 'auth', 60),
    },
    async (request, reply) => {
      const body = asBag(request.body);
      const role = oneOf<ActorRole>((pick(body, 'role') as string | undefined) ?? 'customer', ROLES, 'role');
      const email = requiredString(body, 'email');
      const password = requiredString(body, 'password');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw validationError('"email" must be a valid address', { field: 'email' });
      if (password.length < 8) throw validationError('"password" must be at least 8 characters', { field: 'password' });

      if (role === 'admin') {
        const setupToken = optionalString(body, 'admin_setup_token', 'adminSetupToken');
        const expected = process.env.ADMIN_SETUP_TOKEN;
        if (!expected || setupToken !== expected) {
          throw forbidden('Admin registration requires a valid ADMIN_SETUP_TOKEN', 'ADMIN_SETUP_FORBIDDEN');
        }
      }

      const name = requiredString(body, 'name', 'full_name', 'fullName');
      const lat = optionalNumber(body, 'lat', 'latitude');
      const lng = optionalNumber(body, 'lng', 'longitude', 'lon');

      const profile = await createActor(
        { db: ctx.db, config: ctx.config },
        {
          role,
          name,
          email,
          password,
          lat,
          lng,
          address: optionalString(body, 'address'),
          phone: optionalString(body, 'phone'),
          vehicle: optionalString(body, 'vehicle'),
          capacity: optionalNumber(body, 'capacity'),
          prep_seconds: optionalNumber(body, 'prep_seconds', 'prepSeconds'),
        },
      );

      const auth = profileToAuth(profile);
      reply.code(201);
      return {
        token: signToken(app, ctx.config, auth),
        token_type: 'Bearer',
        expires_in: ctx.config.jwtTtlSeconds,
        actor: profileToApi(profile),
      };
    },
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange email + password for a JWT',
        body: { type: 'object', additionalProperties: true },
      },
      preHandler: rateLimit(ctx, 'auth-login', 120),
    },
    async (request) => {
      const body = asBag(request.body);
      const email = requiredString(body, 'email');
      const password = requiredString(body, 'password');
      const profile = await authenticateCredentials({ db: ctx.db, config: ctx.config }, email, password);
      const auth = profileToAuth(profile);
      return {
        token: signToken(app, ctx.config, auth),
        token_type: 'Bearer',
        expires_in: ctx.config.jwtTtlSeconds,
        actor: profileToApi(profile),
      };
    },
  );

  app.get(
    '/api/auth/me',
    { schema: { tags: ['auth'], summary: 'Current actor + profile', security: [{ bearerAuth: [] }] }, preHandler: [authenticate] },
    async (request) => {
      const auth = request.auth!;
      const actor = await q1<ActorRow>(ctx.db, 'SELECT * FROM actors WHERE id = $1', [auth.actorId]);
      if (!actor) throw notFound('Actor not found', 'ACTOR_NOT_FOUND');
      const profile = await loadProfile(ctx.db, actor);
      return { actor: profileToApi(profile) };
    },
  );

  // Convenience directory used by the demo dashboard (public, read-only).
  app.get('/api/restaurants', { schema: { tags: ['orders'], summary: 'List restaurants (public)' } }, async () => {
    const { rows } = await ctx.db.query(
      'SELECT id, name, lat, lng, prep_seconds FROM restaurants ORDER BY name ASC LIMIT 200',
    );
    return { restaurants: rows };
  });

  app.get('/api/demo/accounts', { schema: { tags: ['auth'], summary: 'Documented demo logins (public)' } }, async () => {
    return {
      password: ctx.config.demoPassword,
      enabled: ctx.config.seedDemo,
      accounts: [
        { role: 'customer', email: 'customer@tomato.test' },
        { role: 'restaurant', email: 'restaurant@tomato.test' },
        { role: 'rider', email: 'rider@tomato.test' },
        { role: 'admin', email: 'admin@tomato.test' },
      ],
    };
  });

  app.get('/api/config', { schema: { tags: ['health'], summary: 'Public runtime configuration' } }, async () => {
    if (!ctx.config.evalMode && ctx.config.isProd) throw badRequest('Disabled in production');
    return {
      city: ctx.config.city,
      eval_mode: ctx.config.evalMode,
      payment_gate: ctx.config.paymentGate,
      offer_ttl_seconds: ctx.config.offerTtlSeconds,
      rider_silence_seconds: ctx.config.riderSilenceSeconds,
      dispatch_radius_m: ctx.config.dispatchRadiusM,
      batch_enabled: ctx.config.batchEnabled,
      surge_enabled: ctx.config.surgeEnabled,
      rate_limit_enabled: ctx.config.rateLimitEnabled,
      features: {
        batching: ctx.config.batchEnabled,
        surge: ctx.config.surgeEnabled,
        rate_limiting: ctx.config.rateLimitEnabled,
        llm_support: Boolean(ctx.config.llm),
      },
    };
  });
}
