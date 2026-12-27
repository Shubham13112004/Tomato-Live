/**
 * Database schema (PostgreSQL dialect, idempotent DDL).
 *
 * The same schema runs on:
 *   - PGlite (embedded Postgres compiled to WASM) → zero-config local/deploy
 *   - any real Postgres (Neon, Supabase, Render, RDS) → production
 *
 * Conventions:
 *   * BIGINT epoch-milliseconds for all timestamps (driver-normalised to JS numbers)
 *   * SMALLINT 0/1 instead of BOOLEAN so both drivers behave identically
 *   * JSON stored as TEXT (portable, no dialect-specific operators needed)
 *   * partial unique indexes to guarantee "one live offer per order"
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS actors (
  id            TEXT PRIMARY KEY,
  role          TEXT NOT NULL,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  is_eval       SMALLINT NOT NULL DEFAULT 0,
  created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS actors_role_idx ON actors (role);

CREATE TABLE IF NOT EXISTS customers (
  id         TEXT PRIMARY KEY,
  actor_id   TEXT NOT NULL,
  name       TEXT NOT NULL,
  phone      TEXT,
  address    TEXT,
  lat        DOUBLE PRECISION,
  lng        DOUBLE PRECISION,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id           TEXT PRIMARY KEY,
  actor_id     TEXT NOT NULL,
  name         TEXT NOT NULL,
  lat          DOUBLE PRECISION NOT NULL,
  lng          DOUBLE PRECISION NOT NULL,
  prep_seconds INTEGER NOT NULL DEFAULT 900,
  created_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id           TEXT PRIMARY KEY,
  actor_id     TEXT NOT NULL,
  name         TEXT NOT NULL,
  vehicle      TEXT NOT NULL DEFAULT 'bike',
  capacity     INTEGER NOT NULL DEFAULT 1,
  status       TEXT NOT NULL DEFAULT 'OFFLINE',   -- OFFLINE | AVAILABLE | BUSY
  lat          DOUBLE PRECISION,
  lng          DOUBLE PRECISION,
  geo_cell     TEXT,
  last_seen_at BIGINT,
  created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS riders_geo_idx ON riders (geo_cell);
CREATE INDEX IF NOT EXISTS riders_online_idx ON riders (status, last_seen_at);
CREATE INDEX IF NOT EXISTS riders_actor_idx ON riders (actor_id);

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS orders (
  id                TEXT PRIMARY KEY,
  customer_id       TEXT NOT NULL,
  restaurant_id     TEXT NOT NULL,
  rider_id          TEXT,
  status            TEXT NOT NULL,
  payment_status    TEXT NOT NULL DEFAULT 'PENDING',
  total             BIGINT NOT NULL,
  currency          TEXT NOT NULL DEFAULT 'INR',
  items             TEXT NOT NULL DEFAULT '[]',
  delivery_lat      DOUBLE PRECISION NOT NULL,
  delivery_lng      DOUBLE PRECISION NOT NULL,
  delivery_address  TEXT,
  prep_seconds      INTEGER NOT NULL DEFAULT 900,
  batch_id          TEXT,
  surge_multiplier  DOUBLE PRECISION NOT NULL DEFAULT 1,
  dispatch_attempts INTEGER NOT NULL DEFAULT 0,
  promised_at       BIGINT,
  tracking_token    TEXT NOT NULL,
  idempotency_key   TEXT,
  eval_exempt       SMALLINT NOT NULL DEFAULT 0,
  version           INTEGER NOT NULL DEFAULT 0,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  accepted_at       BIGINT,
  ready_at          BIGINT,
  assigned_at       BIGINT,
  picked_up_at      BIGINT,
  delivered_at      BIGINT,
  cancelled_at      BIGINT,
  cancel_reason     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS orders_idem_idx
  ON orders (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_idx ON orders (rider_id, status);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders (status, created_at);
CREATE INDEX IF NOT EXISTS orders_dispatch_idx ON orders (status, rider_id);

CREATE TABLE IF NOT EXISTS order_events (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL,
  type        TEXT NOT NULL,
  from_status TEXT,
  to_status   TEXT,
  actor_id    TEXT,
  actor_role  TEXT,
  payload     TEXT,
  created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, created_at);

-- ---------------------------------------------------------------------------
-- Dispatch offers
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS offers (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL,
  rider_id    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'OFFERED',  -- OFFERED | ACCEPTED | DECLINED | EXPIRED | REVOKED
  distance_m  DOUBLE PRECISION,
  attempt     INTEGER NOT NULL DEFAULT 1,
  expires_at  BIGINT NOT NULL,
  created_at  BIGINT NOT NULL,
  responded_at BIGINT,
  reason      TEXT
);
-- one live offer per order: the structural guarantee against double assignment
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_live_per_order
  ON offers (order_id) WHERE status = 'OFFERED';
CREATE INDEX IF NOT EXISTS offers_rider_idx ON offers (rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS offers_expiry_idx ON offers (status, expires_at);

-- ---------------------------------------------------------------------------
-- Payments
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payments (
  id             TEXT PRIMARY KEY,
  order_id       TEXT NOT NULL,
  event_id       TEXT NOT NULL UNIQUE,
  provider       TEXT NOT NULL DEFAULT 'mockpay',
  amount         BIGINT NOT NULL,
  status         TEXT NOT NULL,
  amount_matched SMALLINT NOT NULL DEFAULT 1,
  created_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_order_idx ON payments (order_id);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id     TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  order_id     TEXT,
  amount       BIGINT,
  signature_ts BIGINT,
  raw_body     TEXT,
  received_at  BIGINT NOT NULL,
  processed_at BIGINT
);

-- ---------------------------------------------------------------------------
-- Idempotency keys (HTTP level)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope         TEXT NOT NULL,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER,
  response_body TEXT,
  created_at    BIGINT NOT NULL,
  PRIMARY KEY (scope, key)
);

-- ---------------------------------------------------------------------------
-- Durable async queue
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS jobs (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  payload      TEXT NOT NULL,
  run_at       BIGINT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'PENDING',   -- PENDING | RUNNING | DONE | FAILED
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  dedupe_key   TEXT,
  locked_by    TEXT,
  locked_at    BIGINT,
  finished_at  BIGINT,
  last_error   TEXT,
  created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_due_idx ON jobs (status, run_at);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_dedupe_idx
  ON jobs (dedupe_key) WHERE status = 'PENDING' AND dedupe_key IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Analytics / AI support
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rider_tracks (
  id          TEXT PRIMARY KEY,
  rider_id    TEXT NOT NULL,
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  recorded_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS rider_tracks_idx ON rider_tracks (rider_id, recorded_at);
CREATE INDEX IF NOT EXISTS rider_tracks_time_idx ON rider_tracks (recorded_at);

CREATE TABLE IF NOT EXISTS support_logs (
  id         TEXT PRIMARY KEY,
  order_id   TEXT,
  actor_id   TEXT,
  question   TEXT NOT NULL,
  answer     TEXT NOT NULL,
  grounded   SMALLINT NOT NULL DEFAULT 1,
  tools      TEXT NOT NULL DEFAULT '[]',
  latency_ms INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS delay_classifications (
  id         TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL,
  reason     TEXT NOT NULL,
  confidence DOUBLE PRECISION NOT NULL,
  evidence   TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS delay_classifications_order_idx ON delay_classifications (order_id, created_at);
`;
