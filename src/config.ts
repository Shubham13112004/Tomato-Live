/**
 * Central, validated configuration. Everything is driven by env vars so the
 * same image runs locally, in CI and on the deployment target without code
 * changes.
 */
import { randomBytes } from 'node:crypto';

export type PaymentGate = 'off' | 'accept' | 'dispatch';

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface Config {
  env: string;
  isProd: boolean;
  service: string;
  version: string;
  buildTime: string;
  port: number;
  host: string;
  logLevel: string;

  jwtSecret: string;
  jwtTtlSeconds: number;

  databaseUrl?: string;
  pgliteDir: string;
  dbPoolMax: number;

  dispatchRadiusM: number;
  dispatchMaxRadiusM: number;
  dispatchRetryMs: number;
  offerTtlSeconds: number;
  riderSilenceSeconds: number;
  batchEnabled: boolean;
  batchRadiusM: number;
  surgeEnabled: boolean;
  workerConcurrency: number;

  webhookSecret: string;
  webhookToleranceSeconds: number;
  paymentGate: PaymentGate;
  autoAcceptAfterPayment: boolean;
  strictPaymentAmount: boolean;

  evalMode: boolean;

  rateLimitEnabled: boolean;
  rateLimitPerMinute: number;
  locationRateLimitPerMinute: number;

  llm?: LlmConfig;

  seedDemo: boolean;
  keepaliveUrl: string | null;
  demoPassword: string;

  city: { name: string; lat: number; lng: number };
}

function str(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const v = env[key];
  return v === undefined || v === '' ? fallback : v;
}

function optStr(env: NodeJS.ProcessEnv, key: string): string | null {
  const v = env[key];
  return v === undefined || v === '' ? null : v;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${key}: ${raw}`);
  return n;
}

function bool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const environment = str(env, 'NODE_ENV', 'development');
  const isProd = environment === 'production';
  const evalMode = bool(env, 'EVAL_MODE', false);

  let jwtSecret = str(env, 'JWT_SECRET', '');
  if (!jwtSecret) {
    if (isProd) throw new Error('JWT_SECRET must be set when NODE_ENV=production');
    jwtSecret = 'dev-only-secret-change-me-please-32chars';
  }
  if (isProd && jwtSecret.length < 16) {
    throw new Error('JWT_SECRET must be at least 16 characters in production');
  }

  const paymentGate = str(env, 'PAYMENT_GATE', 'accept') as PaymentGate;
  if (!['off', 'accept', 'dispatch'].includes(paymentGate)) {
    throw new Error(`PAYMENT_GATE must be one of off|accept|dispatch, got ${paymentGate}`);
  }

  const llmBaseUrl = str(env, 'LLM_BASE_URL', '');
  const llmApiKey = str(env, 'LLM_API_KEY', '');

  return {
    env: environment,
    isProd,
    service: 'tomato-live',
    version: str(env, 'APP_VERSION', '1.0.0'),
    buildTime: str(env, 'BUILD_TIME', new Date().toISOString()),
    port: num(env, 'PORT', 8080),
    host: str(env, 'HOST', '0.0.0.0'),
    logLevel: str(env, 'LOG_LEVEL', isProd ? 'info' : 'debug'),

    jwtSecret,
    jwtTtlSeconds: num(env, 'JWT_TTL_SECONDS', 86_400),

    databaseUrl: str(env, 'DATABASE_URL', '') || undefined,
    pgliteDir: str(env, 'PGLITE_DIR', '.data/pglite'),
    dbPoolMax: num(env, 'DB_POOL_MAX', 10),

    dispatchRadiusM: num(env, 'DISPATCH_RADIUS_M', 5000),
    dispatchMaxRadiusM: num(env, 'DISPATCH_MAX_RADIUS_M', 12000),
    dispatchRetryMs: num(env, 'DISPATCH_RETRY_MS', 4000),
    offerTtlSeconds: num(env, 'OFFER_TTL_SECONDS', 30),
    riderSilenceSeconds: num(env, 'RIDER_SILENCE_SECONDS', 60),
    batchEnabled: bool(env, 'BATCH_ENABLED', false),
    batchRadiusM: num(env, 'BATCH_RADIUS_M', 900),
    surgeEnabled: bool(env, 'SURGE_ENABLED', true),
    workerConcurrency: num(env, 'WORKER_CONCURRENCY', 8),

    webhookSecret: str(env, 'WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
    webhookToleranceSeconds: num(env, 'WEBHOOK_TOLERANCE_SECONDS', 300),
    paymentGate,
    autoAcceptAfterPayment: bool(env, 'AUTO_ACCEPT_AFTER_PAYMENT', true),
    strictPaymentAmount: bool(env, 'STRICT_PAYMENT_AMOUNT', false),

    evalMode,

    rateLimitEnabled: bool(env, 'RATE_LIMIT_ENABLED', !evalMode),
    rateLimitPerMinute: num(env, 'RATE_LIMIT_PER_MINUTE', 1200),
    locationRateLimitPerMinute: num(env, 'LOCATION_RATE_LIMIT_PER_MINUTE', 2400),

    llm: llmBaseUrl && llmApiKey
      ? {
          baseUrl: llmBaseUrl.replace(/\/+$/, ''),
          apiKey: llmApiKey,
          model: str(env, 'LLM_MODEL', 'gpt-4o-mini'),
        }
      : undefined,

    seedDemo: bool(env, 'SEED_DEMO', true),
    keepaliveUrl: optStr(env, 'KEEPALIVE_URL'),
    demoPassword: str(env, 'DEMO_PASSWORD', 'Password123!'),

    city: {
      name: str(env, 'CITY_NAME', 'Mumbai'),
      lat: num(env, 'CITY_LAT', 19.076),
      lng: num(env, 'CITY_LNG', 72.8777),
    },
  };
}

/** Random secret used by tests / ephemeral environments. */
export function randomSecret(): string {
  return randomBytes(32).toString('hex');
}
