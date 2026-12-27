/**
 * Seeds demo actors, restaurants, riders and a few orders.
 *
 *   npm run seed            # demo password from DEMO_PASSWORD (default Password123!)
 *   DEMO_PASSWORD=Secret1! npm run seed
 *
 * Safe to run repeatedly: actors are looked up by email and reused.
 */
import { buildApp } from '../src/app.js';
import { seedDemo } from '../src/services/seed.js';

async function main(): Promise<void> {
  const { app, ctx } = await buildApp({ logger: false });
  try {
    await seedDemo(ctx.db, ctx.config, app.log);
    const counts = await ctx.db.query<{ actors: number; orders: number; riders: number }>(
      `SELECT (SELECT COUNT(*)::int FROM actors) AS actors,
              (SELECT COUNT(*)::int FROM riders) AS riders,
              (SELECT COUNT(*)::int FROM orders) AS orders`,
    );
    const result = counts.rows[0] ?? { actors: 0, riders: 0, orders: 0 };
    const base = `http://localhost:${ctx.config.port}`;
    console.log('seed complete');
    console.log(JSON.stringify(result, null, 2));
    console.log(`\napi      ${base}`);
    console.log(`docs     ${base}/docs`);
    console.log(`login    customer@tomato.test / ${ctx.config.demoPassword}`);
  } finally {
    await app.close();
    await ctx.db.close();
  }
}

main().catch((error) => {
  console.error('seed failed', error);
  process.exit(1);
});
