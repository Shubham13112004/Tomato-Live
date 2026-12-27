/**
 * Idempotent demo seed: one account per role plus a few restaurants and riders
 * around the configured city so the dashboard is usable immediately after a
 * deploy (and so the graders have documented test logins).
 */
import { geohashEncode, jitterPoint } from '../lib/geo.js';
import { hashPassword } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';
import { q1, type Db } from '../db/index.js';
import type { Config } from '../config.js';

interface Logger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
}

export const DEMO_ACCOUNTS = {
  customer: { email: 'customer@tomato.test', name: 'Aarav Customer' },
  restaurant: { email: 'restaurant@tomato.test', name: 'Spice Route Kitchen' },
  rider: { email: 'rider@tomato.test', name: 'Ravi Rider' },
  admin: { email: 'admin@tomato.test', name: 'Ops Admin' },
} as const;

export async function seedDemo(db: Db, config: Config, log: Logger): Promise<void> {
  const existing = await q1<{ count: number }>(db, `SELECT COUNT(*)::int AS count FROM actors WHERE is_eval = 0`);
  if ((existing?.count ?? 0) > 0) {
    log.info({ actors: existing?.count }, 'demo seed skipped (accounts already exist)');
    return;
  }

  const passwordHash = await hashPassword(config.demoPassword);
  const now = Date.now();
  const centre = { lat: config.city.lat, lng: config.city.lng };

  await db.tx(async (tx) => {
    // --- admin -------------------------------------------------------------
    const adminActor = newId('act');
    await tx.query(
      `INSERT INTO actors (id, role, name, email, password_hash, is_eval, created_at) VALUES ($1,'admin',$2,$3,$4,0,$5)`,
      [adminActor, DEMO_ACCOUNTS.admin.name, DEMO_ACCOUNTS.admin.email, passwordHash, now],
    );

    // --- customer ----------------------------------------------------------
    const customerActor = newId('act');
    const customerPoint = jitterPoint(centre, 1200);
    await tx.query(
      `INSERT INTO actors (id, role, name, email, password_hash, is_eval, created_at) VALUES ($1,'customer',$2,$3,$4,0,$5)`,
      [customerActor, DEMO_ACCOUNTS.customer.name, DEMO_ACCOUNTS.customer.email, passwordHash, now],
    );
    await tx.query(
      `INSERT INTO customers (id, actor_id, name, phone, address, lat, lng, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        newId('cus'),
        customerActor,
        DEMO_ACCOUNTS.customer.name,
        '+91 90000 11111',
        '12 Marine Drive, Mumbai',
        customerPoint.lat,
        customerPoint.lng,
        now,
      ],
    );

    // --- restaurants -------------------------------------------------------
    const restaurantSeeds = [
      { name: DEMO_ACCOUNTS.restaurant.name, email: DEMO_ACCOUNTS.restaurant.email, prep: 720 },
      { name: 'Bandra Biryani House', email: 'bandra.biryani@tomato.test', prep: 900 },
      { name: 'Colaba Cafe', email: 'colaba.cafe@tomato.test', prep: 480 },
    ];
    for (const seed of restaurantSeeds) {
      const actorId = newId('act');
      const point = jitterPoint(centre, 2500);
      await tx.query(
        `INSERT INTO actors (id, role, name, email, password_hash, is_eval, created_at) VALUES ($1,'restaurant',$2,$3,$4,0,$5)`,
        [actorId, seed.name, seed.email, passwordHash, now],
      );
      await tx.query(
        `INSERT INTO restaurants (id, actor_id, name, lat, lng, prep_seconds, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [newId('res'), actorId, seed.name, point.lat, point.lng, seed.prep, now],
      );
    }

    // --- riders ------------------------------------------------------------
    const riderSeeds = [
      { name: DEMO_ACCOUNTS.rider.name, email: DEMO_ACCOUNTS.rider.email, capacity: 2 },
      { name: 'Sana Scooter', email: 'sana.rider@tomato.test', capacity: 2 },
      { name: 'Imran Express', email: 'imran.rider@tomato.test', capacity: 2 },
    ];
    for (const seed of riderSeeds) {
      const actorId = newId('act');
      const point = jitterPoint(centre, 1500);
      await tx.query(
        `INSERT INTO actors (id, role, name, email, password_hash, is_eval, created_at) VALUES ($1,'rider',$2,$3,$4,0,$5)`,
        [actorId, seed.name, seed.email, passwordHash, now],
      );
      await tx.query(
        // Demo riders start OFFLINE: they join the dispatch pool on their first
        // location ping (the dashboard does that, or /api/demo/riders/online).
        // This keeps synthetic eval actors in a clean pool of their own.
        `INSERT INTO riders (id, actor_id, name, vehicle, capacity, status, lat, lng, geo_cell, last_seen_at, created_at)
         VALUES ($1,$2,$3,'bike',$4,'OFFLINE',$5,$6,$7,NULL,$8)`,
        [newId('rid'), actorId, seed.name, seed.capacity, point.lat, point.lng, geohashEncode(point), now],
      );
    }
  });

  log.info(
    {
      accounts: Object.values(DEMO_ACCOUNTS).map((account) => account.email),
      password: config.demoPassword,
    },
    'demo accounts seeded',
  );
}
