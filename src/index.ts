/**
 * Server entrypoint: build the app, start workers, listen, shut down cleanly.
 */
import { buildApp, startWorkers } from './app.js';

async function main(): Promise<void> {
  const { app, ctx } = await buildApp({ logger: true });
  const stopWorkers = await startWorkers(ctx, app);

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    try {
      await stopWorkers();
      await app.close();
      await ctx.db.close();
    } catch (error) {
      app.log.error({ error: error instanceof Error ? error.message : String(error) }, 'shutdown error');
    }
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    app.log.error({ reason: reason instanceof Error ? reason.stack : String(reason) }, 'unhandled rejection');
  });

  await app.listen({ port: ctx.config.port, host: ctx.config.host });

  // Free-tier hosts suspend idle instances. A self-ping every 5 minutes keeps
  // the process (and therefore the SSE/webhook endpoints) responsive.
  // Render exposes the public URL automatically, so a free instance keeps itself
  // warm without extra configuration.
  const keepaliveUrl = ctx.config.keepaliveUrl ?? process.env.RENDER_EXTERNAL_URL ?? null;
  if (keepaliveUrl) {
    const target = `${keepaliveUrl.replace(/\/$/, '')}/health`;
    const timer = setInterval(() => {
      void fetch(target, { signal: AbortSignal.timeout(20_000) })
        .then((res) => app.log.debug({ status: res.status }, 'keepalive ping'))
        .catch((error: unknown) =>
          app.log.warn({ error: error instanceof Error ? error.message : String(error) }, 'keepalive ping failed'),
        );
    }, 5 * 60 * 1000);
    timer.unref();
    app.log.info({ target }, 'keepalive self-ping enabled (every 5 min)');
  }

  const base = `http://localhost:${ctx.config.port}`;
  app.log.info(
    {
      dashboard: base,
      docs: `${base}/docs`,
      openapi: `${base}/docs/json`,
      health: `${base}/health`,
      metrics: `${base}/api/ops/metrics`,
      eval_mode: ctx.config.evalMode,
      payment_gate: ctx.config.paymentGate,
      webhook_secret_hint: ctx.config.webhookSecret.startsWith('whsec_') ? 'configured (whsec_…)' : 'custom',
      database: ctx.db.info(),
    },
    'Tomato Live is up',
  );
}

main().catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('fatal startup error', error);
  process.exit(1);
});
