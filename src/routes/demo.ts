/**
 * Serves the optional single-page dashboard. It is a thin client over the same
 * public API (no hidden endpoints), useful for a live demo of dispatch + SSE.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppContext } from '../app.js';

let cached: string | null = null;

async function loadHtml(): Promise<string> {
  if (cached) return cached;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../public/index.html'),
    path.resolve(here, '../../src/public/index.html'),
    path.resolve(process.cwd(), 'src/public/index.html'),
    path.resolve(process.cwd(), 'dist/public/index.html'),
  ];
  for (const file of candidates) {
    if (existsSync(file)) {
      cached = await readFile(file, 'utf8');
      return cached;
    }
  }
  cached = '<!doctype html><h1>Tomato Live</h1><p>Dashboard asset missing. API docs: <a href="/docs">/docs</a></p>';
  return cached;
}

export async function demoRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const serve = async (_request: unknown, reply: FastifyReply): Promise<void> => {
    reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(await loadHtml());
  };

  app.get('/', { schema: { tags: ['health'], summary: 'Live dashboard (HTML)' } }, serve);
  app.get('/demo', { schema: { tags: ['health'], summary: 'Live dashboard (alias)' } }, serve);

  /**
   * Demo helper: brings the seeded demo riders online so the dashboard can show a
   * real dispatch. Only touches non-eval riders; expires their availability after
   * the normal silence window unless they keep pinging.
   */
  app.post(
    '/api/demo/riders/online',
    { schema: { tags: ['health'], summary: 'Bring seeded demo riders online (dashboard helper)' } },
    async () => {
      const now = Date.now();
      const { rows } = await ctx.db.query<{ id: string; name: string }>(
        `UPDATE riders SET status = 'AVAILABLE', last_seen_at = $1
          WHERE actor_id IN (SELECT id FROM actors WHERE is_eval = 0)
            AND lat IS NOT NULL AND lng IS NOT NULL
          RETURNING id, name`,
        [now],
      );
      return { riders_online: rows.length, riders: rows };
    },
  );

  app.get('/api/demo/state', { schema: { tags: ['health'], summary: 'Compact state for the dashboard' } }, async () => {
    const orders = await ctx.db.query(
      `SELECT id, status, rider_id, total, created_at FROM orders ORDER BY created_at DESC LIMIT 10`,
    );
    const riders = await ctx.db.query(
      `SELECT id, name, status, lat, lng, last_seen_at FROM riders ORDER BY last_seen_at DESC NULLS LAST LIMIT 10`,
    );
    return {
      orders: orders.rows.map((row) => {
        const r = row as Record<string, unknown>;
        return { ...r, created_at: new Date(Number(r.created_at)).toISOString() };
      }),
      riders: riders.rows.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          ...r,
          last_seen_at: r.last_seen_at ? new Date(Number(r.last_seen_at)).toISOString() : null,
        };
      }),
      metrics: {
        queue: ctx.queue.stats(),
        dispatch: ctx.dispatch.stats(),
        sse_streams: ctx.tracking.activeStreams,
      },
    };
  });
}
