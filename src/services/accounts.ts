/**
 * Actor + profile management (customer / restaurant / rider / admin).
 * Shared by registration, demo seeding and the eval harness.
 */
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';
import { geohashEncode, jitterPoint } from '../lib/geo.js';
import { conflict, notFound, unauthorized } from '../lib/errors.js';
import { q1, type Db } from '../db/index.js';
import type { Config } from '../config.js';
import type { ActorRow, ActorRole, AuthContext, CustomerRow, RestaurantRow, RiderRow } from '../domain/types.js';

export interface CreateActorInput {
  role: ActorRole;
  name: string;
  email: string;
  password?: string;
  lat?: number;
  lng?: number;
  address?: string;
  phone?: string;
  vehicle?: string;
  capacity?: number;
  prep_seconds?: number;
  isEval?: boolean;
}

export interface ActorProfile {
  actor: ActorRow;
  customer?: CustomerRow;
  restaurant?: RestaurantRow;
  rider?: RiderRow;
}

export interface AccountDeps {
  db: Db;
  config: Config;
}

export function generateEmail(role: string): string {
  return `${role}.${Math.random().toString(36).slice(2, 10)}@tomato.test`;
}

export async function findActorByEmail(db: Db, email: string): Promise<ActorRow | null> {
  return q1<ActorRow>(db, 'SELECT * FROM actors WHERE email = $1', [email.toLowerCase()]);
}

export async function loadProfile(db: Db, actor: ActorRow): Promise<ActorProfile> {
  const profile: ActorProfile = { actor };
  if (actor.role === 'customer') {
    profile.customer = (await q1<CustomerRow>(db, 'SELECT * FROM customers WHERE actor_id = $1', [actor.id])) ?? undefined;
  } else if (actor.role === 'restaurant') {
    profile.restaurant =
      (await q1<RestaurantRow>(db, 'SELECT * FROM restaurants WHERE actor_id = $1', [actor.id])) ?? undefined;
  } else if (actor.role === 'rider') {
    profile.rider = (await q1<RiderRow>(db, 'SELECT * FROM riders WHERE actor_id = $1', [actor.id])) ?? undefined;
  }
  return profile;
}

export async function createActor(deps: AccountDeps, input: CreateActorInput): Promise<ActorProfile> {
  const { db, config } = deps;
  const email = input.email.toLowerCase().trim();
  const existing = await findActorByEmail(db, email);
  if (existing) throw conflict('EMAIL_TAKEN', `An account with email ${email} already exists`);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw conflict('INVALID_EMAIL', 'A valid email address is required');
  }

  const now = Date.now();
  const actorId = newId('act');
  const passwordHash = input.password ? await hashPassword(input.password) : null;
  const lat = input.lat ?? config.city.lat;
  const lng = input.lng ?? config.city.lng;

  await db.tx(async (tx) => {
    await tx.query(
      `INSERT INTO actors (id, role, name, email, password_hash, is_eval, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [actorId, input.role, input.name, email, passwordHash, input.isEval ? 1 : 0, now],
    );

    if (input.role === 'customer') {
      await tx.query(
        `INSERT INTO customers (id, actor_id, name, phone, address, lat, lng, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [newId('cus'), actorId, input.name, input.phone ?? null, input.address ?? 'Mumbai', lat, lng, now],
      );
    } else if (input.role === 'restaurant') {
      await tx.query(
        `INSERT INTO restaurants (id, actor_id, name, lat, lng, prep_seconds, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [newId('res'), actorId, input.name, lat, lng, input.prep_seconds ?? 900, now],
      );
    } else if (input.role === 'rider') {
      const point = jitterPoint({ lat, lng }, 900);
      await tx.query(
        `INSERT INTO riders (id, actor_id, name, vehicle, capacity, status, lat, lng, geo_cell, last_seen_at, created_at)
         VALUES ($1,$2,$3,$4,$5,'AVAILABLE',$6,$7,$8,$9,$10)`,
        [
          newId('rid'),
          actorId,
          input.name,
          input.vehicle ?? 'bike',
          Math.min(5, Math.max(1, input.capacity ?? 1)),
          point.lat,
          point.lng,
          geohashEncode(point),
          now,
          now,
        ],
      );
    }
  });

  const actor = await findActorByEmail(db, email);
  if (!actor) throw notFound('Actor creation failed', 'ACTOR_CREATE_FAILED');
  return loadProfile(db, actor);
}

export async function authenticateCredentials(
  deps: AccountDeps,
  email: string,
  password: string,
): Promise<ActorProfile> {
  const actor = await findActorByEmail(deps.db, email);
  if (!actor) throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  const ok = await verifyPassword(password, actor.password_hash);
  if (!ok) throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  return loadProfile(deps.db, actor);
}

export function profileToAuth(profile: ActorProfile): AuthContext {
  return {
    actorId: profile.actor.id,
    role: profile.actor.role,
    name: profile.actor.name,
    customerId: profile.customer?.id,
    restaurantId: profile.restaurant?.id,
    riderId: profile.rider?.id,
    isEval: Boolean(profile.actor.is_eval),
  };
}

export function profileToApi(profile: ActorProfile): Record<string, unknown> {
  return {
    actor_id: profile.actor.id,
    role: profile.actor.role,
    name: profile.actor.name,
    email: profile.actor.email,
    is_eval: Boolean(profile.actor.is_eval),
    customer_id: profile.customer?.id ?? null,
    restaurant_id: profile.restaurant?.id ?? null,
    rider_id: profile.rider?.id ?? null,
    profile: profile.customer ?? profile.restaurant ?? profile.rider ?? null,
  };
}
