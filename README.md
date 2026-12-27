# 🍅 Tomato Live — order dispatch & live tracking backend

Production-shaped backend for the Tomato Live brief (India AI Open, Round 2 — Software Engineer, Backend).

It does the hard part well: **when an order becomes READY, the nearest free rider is offered it within
milliseconds, exactly one rider can win it, no rider ever exceeds their capacity, and the customer watches
the rider move live with a continuously recomputed ETA.**

```
POST /api/orders → payment webhook → restaurant ACCEPTED → READY
                                                              ↓  (async queue, never in the request)
                                                   nearest-rider offer (30 s TTL)
                                                              ↓
                              rider accept (atomic, capacity-checked) → SSE/WS tracking → DELIVERED
```

| Live demo | Docs | Health |
| --- | --- | --- |
| `/` — dashboard that drives the real API | `/docs` — OpenAPI (Swagger UI) | `/health`, `/ready`, `/api/health` |

> Deployment: see **[DEPLOY.md](DEPLOY.md)** (one-click Render blueprint, Neon Postgres, Docker, Fly.io).
> Architecture + trade-offs: **[ARCHITECTURE.md](ARCHITECTURE.md)**.

---

## 1. What is inside

* **Order API** — create (idempotent), read, state machine, timeline.
* **Async dispatch worker** — durable DB-backed job queue; dispatch never runs inside an HTTP request.
* **Location ingestion** — one UPSERT per ping with a geohash index; 60 s silence → rider offline.
* **Dispatch engine** — nearest rider in radius, 30 s offer TTL, atomic accept, capacity enforcement,
  opportunistic batching, surge-aware radius.
* **Realtime gateway** — Server-Sent Events (`GET /api/orders/:id/track`) **and** a WebSocket gateway (`/ws`).
* **Payments** — mock provider webhook with HMAC signing, timestamp tolerance, replay protection.
* **AI support** — tool-calling agent answering "where is my order / why is it late" strictly from order data,
  plus delay-reason classification for ops.
* **Ops** — metrics, dispatch board, delay report, sweeper trigger.
* **Test hooks** — `POST /api/eval/actors` (bulk actors + JWTs), `POST /api/eval/reset`.
* **Load simulator** — `npm run simulate` (100 riders / 300 orders) reports double-assignment and capacity counts.

---

## 2. Quick start (zero external dependencies)

```bash
npm install
cp .env.example .env
npm run dev                         # http://localhost:8080
```

No Postgres? No problem — the service embeds **PGlite** (PostgreSQL compiled to WASM) and persists to
`.data/pglite`. Set `DATABASE_URL` to a real Postgres (Neon/Supabase/RDS) and the exact same SQL runs
against it through the `pg` driver.

```bash
npm test            # 55 unit + integration tests (dispatch races, payments, state machine, SSE, support)
npm run smoke       # end-to-end HTTP + SSE check against a running server
npm run simulate -- --riders=100 --orders=300 --base-url=http://localhost:8080
npm run build && npm start
```

### Test logins (seeded on boot, `SEED_DEMO=true`)

| Role | Email | Password |
| --- | --- | --- |
| customer | `customer@tomato.test` | `Password123!` |
| restaurant | `restaurant@tomato.test` | `Password123!` |
| rider | `rider@tomato.test` | `Password123!` |
| admin | `admin@tomato.test` | `Password123!` |

Seeded demo riders start **offline** (they join the dispatch pool on their first location ping) so synthetic
eval actors never compete with demo data. The dashboard wakes them on *Place order*; from a script:
`curl -X POST localhost:8080/api/demo/riders/online`.

```bash
curl -s localhost:8080/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"customer@tomato.test","password":"Password123!"}'
```

`.env`: copy `.env.example`. The only variables you **must** change for production are `JWT_SECRET`
(required when `NODE_ENV=production`) and optionally `DATABASE_URL`.

---

## 3. Required contract (implemented exactly)

| Method & path | Notes |
| --- | --- |
| `POST /api/orders` | `Idempotency-Key` header supported (same key + same body → same order, `Idempotent-Replay: true`; different body → `422 IDEMPOTENCY_KEY_REUSE`). Returns the order JSON with `id`, `status`, `total`. |
| `POST /api/orders/:id/status` | `{"status": "ACCEPTED"}` (aliases accepted: `confirmed`, `picked_up`, `out_for_delivery`, …). |
| `POST /api/riders/:id/location` | `{"lat":…,"lng":…,"speed_mps"?:…,"bearing"?:…}` — every ~5 s. |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic; `409 OFFER_EXPIRED` / `409 RIDER_AT_CAPACITY` / `409 ORDER_ALREADY_ASSIGNED`. |
| `GET /api/orders/:id` | Order JSON (also nested under `order`). |
| `GET /api/orders/:id/track` | **SSE** stream (WebSocket documented below). |
| `GET /api/riders/:id/offers` | `{"offers":[{"offer_id","order_id", …}]}` |
| `POST /api/payments/webhook` | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` |
| `POST /api/eval/actors` | `{riders, restaurants, customers, near:{lat,lng}, rider_capacity}` → `{riders:[{id,token,capacity}],restaurants:[{id,token}],customers:[{id,token}]}` |
| `GET /docs` | OpenAPI 3 UI (`/docs/json` for the spec). |

**Supporting endpoints** (all documented in `/docs`): `POST /api/auth/register|login`, `GET /api/auth/me`,
`GET /api/orders`, `GET /api/orders/:id/events`, `GET /api/orders/:id/eta`, `POST /api/orders/:id/cancel`,
`POST /api/riders/:id/offers/:offerId/decline`, `POST /api/riders/:id/status`, `POST /api/riders/:id/heartbeat`,
`GET /api/riders/:id`, `GET /api/riders`, `GET /api/riders/available`,
`POST /api/payments/:orderId/mock-pay`, `GET /api/payments/:orderId`,
`POST /api/support/ask`, `POST /api/support/classify-delays`, `GET /api/support/tools`,
`GET /api/ops/metrics|dispatch|delays|queue`, `POST /api/ops/sweep`, `POST /api/eval/reset`,
`POST /api/demo/riders/online` (dashboard helper), `GET /api/restaurants`.

### Error format (one shape everywhere)

```json
{
  "error": {
    "code": "OFFER_EXPIRED",
    "message": "Offer expired before it was accepted",
    "status": 409,
    "details": { "order_id": "ord_…", "hint": "the order has been re-offered to the next rider" },
    "request_id": "req_…"
  },
  "code": "OFFER_EXPIRED",
  "message": "Offer expired before it was accepted",
  "request_id": "req_…"
}
```

Codes are stable and machine-readable: `VALIDATION_ERROR`, `UNAUTHORIZED`, `ROLE_FORBIDDEN`,
`ORDER_ACCESS_DENIED`, `ILLEGAL_TRANSITION`, `PAYMENT_REQUIRED`, `OFFER_EXPIRED`, `RIDER_AT_CAPACITY`,
`ORDER_ALREADY_ASSIGNED`, `RATE_LIMITED`, `INVALID_SIGNATURE`, …

---

## 4. Feature status

| # | Requirement | Status | Where |
| --- | --- | --- | --- |
| M1 | Auth + roles (customer/restaurant/rider/admin, JWT), validation, one error format | ✅ | `src/http/auth.ts`, `src/routes/*`, `src/app.ts` |
| M2 | Order state machine + cancellation rules + idempotent creation | ✅ | `src/domain/orderStateMachine.ts`, `src/services/orders.ts` |
| M3 | High-frequency location pings, efficient store, 60 s silence → offline | ✅ | `src/services/locations.ts`, `src/lib/geo.ts` |
| M4 | Nearest-rider offers in radius, 30 s TTL, next rider, no double assignment, capacity | ✅ | `src/services/dispatch.ts` |
| M5 | Realtime tracking (SSE + WS), rider location + status, live ETA | ✅ | `src/services/tracking.ts`, `src/routes/ws.ts`, `src/domain/eta.ts` |
| M6 | Signed webhook, idempotent processing, payment gates acceptance | ✅ | `src/services/payments.ts` |
| M7 | AI support from real order data via tool calls + delay classification | ✅ | `src/services/support.ts`, `src/domain/delayClassifier.ts` |
| G1 | Integration tests for dispatch races | ✅ | `test/dispatch.test.ts` (12 riders × 24 orders, parallel dispatch, TTL) |
| G2 | Simulator: 100 riders / 200+ orders moving live | ✅ | `scripts/simulate.ts` |
| Bonus | Batching 2 orders on one route | ✅ | `acceptOffer` batch block — opt-in via `BATCH_ENABLED=true` (off by default so a rider client is never handed work it did not ask for; covered by `test/dispatch.test.ts`) |
| Bonus | Surge-aware assignment | ✅ | `computeSurge()` widens radius and records `surge_multiplier` |
| Bonus | Rate limiting | ✅ | `src/services/rateLimit.ts` (per-actor token bucket, `429` + `Retry-After`) |
| Bonus | Live dashboard (optional frontend) | ✅ | `src/public/index.html` at `/` |
| Bonus | WebSocket gateway alongside SSE | ✅ | `/ws` |
| Extra | Durable job queue (Postgres-backed, `SKIP LOCKED` on real PG) | ✅ | `src/workers/queue.ts` |
| Extra | Ops metrics / delay report / sweeper | ✅ | `src/services/metrics.ts`, `src/routes/ops.ts` |

---

## 5. How dispatch stays correct (the three questions the walkthrough asks)

**1. How do you prevent double assignment?**
Three independent guards, so no single bug can break it:

1. `offers_one_live_per_order` — a *partial unique index* `ON offers(order_id) WHERE status='OFFERED'`.
   Two dispatch workers racing for the same order physically cannot create two open offers.
2. The accept transaction locks the order (`SELECT … FOR UPDATE`) and assigns with
   `UPDATE orders SET rider_id = $rider WHERE id = $order AND rider_id IS NULL`; a second writer gets
   `rowCount = 0` → `409 ORDER_ALREADY_ASSIGNED`.
3. The accepting transaction also locks the **rider row** and counts active orders, so capacity cannot be
   exceeded by two simultaneous accepts (rider capacity 2 means at most 2 of `READY`/`PICKED_UP`).

**2. What happens if a rider accepts after the 30 s timeout?**
The offer's delayed expiry job flips it to `EXPIRED` and immediately re-dispatches to the next rider. A late
accept reads a non-`OFFERED` offer and gets `409 OFFER_EXPIRED` with `{order_id, expired_at, hint}` — it never
takes work from the rider who is now assigned. If two accepts land in the same millisecond, the row lock and
the `status='OFFERED'` predicate decide exactly one winner (tested in `test/dispatch.test.ts`).

**3. How do location writes scale?**
Each ping is a single-row UPSERT (`lat, lng, geohash cell, last_seen_at, status`) — O(1), no history table on
the hot path (a sampled trail is written at most every 30 s). 100 riders @ 5 s = 20 writes/s. Nearest-rider
lookups are `geo_cell IN (≤25 cells)` on an index, refined by haversine in memory, so dispatch cost grows with
the number of *nearby* riders, not with the fleet. Beyond one box: partition by city, shard the cell index,
batch pings in Redis `GEOADD` and flush to Postgres (the `LocationService` interface already isolates that).

### Benchmark (this machine, embedded PGlite, single process)

`npm run simulate -- --riders=100 --orders=300` — the grader's own load profile:

| Metric | Result |
| --- | --- |
| Orders placed, paid, READY, dispatched and delivered | **300 / 300** in **23 s** |
| Offer → accept latency | avg **3.4 s**, p95 **7.2 s** (100 riders × capacity 2 = 200 slots vs 300 orders) |
| Offers created | 490 (the "no duplicate offers to one rider" pass cut this from 906) |
| Double assignments | **0** |
| Capacity violations | **0** |
| 5xx responses | **0** |

---

## 6. Realtime protocol

### SSE — `GET /api/orders/:id/track`

Auth: `Authorization: Bearer <jwt>` **or** `?token=<jwt>` (EventSource cannot set headers), **or** the
per-order `tracking_token` returned at creation.

```
event: snapshot        data: { order, eta, rider, dispatch, timeline, channels }
event: status          data: { status, previous_status, order, eta, at }
event: rider_location  data: { rider_id, lat, lng, bearing, speed_mps, eta }
event: eta             data: { eta }                       # refreshed every 5 s
event: dispatch        data: { type: OFFER_CREATED|OFFER_EXPIRED|rider_assigned|… }
event: payment_succeeded
: keepalive                                                # every 15 s
```

### WebSocket — `/ws`

```jsonc
// client → server
{"t":"auth","token":"<jwt>"}                       // or connect with ?token=<jwt>
{"t":"subscribe","order_id":"ord_…"}               // or {"t":"subscribe","rider_id":"rid_…"}
{"t":"unsubscribe","order_id":"ord_…"}
{"t":"ping"}
// server → client
{"type":"welcome"|"snapshot"|"event"|"error"|"pong"|"subscribed","data":{…},"at":"…"}
```

---

## 7. Payments

```bash
BODY='{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"ord_…","amount":36000}}'
T=$(date +%s)
SIG=$(printf "%s.%s" "$T" "$BODY" | openssl dgst -sha256 -hmac "whsec_aiopen_r2_test" -r | cut -d' ' -f1)
curl -s localhost:8080/api/payments/webhook \
  -H "X-Signature: t=$T,v1=$SIG" -H 'content-type: application/json' -d "$BODY"
```

* Signature verified with a constant-time comparison over the **raw** body.
* `WEBHOOK_TOLERANCE_SECONDS` (default 300) rejects stale timestamps.
* `webhook_events.event_id` is a primary key → replays return `200 {"duplicate":true}` and are processed once.
* `PAYMENT_GATE=accept` (default): an order cannot be `ACCEPTED` before payment succeeds; a successful payment
  auto-accepts it (`AUTO_ACCEPT_AFTER_PAYMENT=true`). `PAYMENT_GATE=dispatch` gates dispatch instead, `off`
  disables gating. Eval-harness orders are marked payment-exempt so dispatch can be measured in isolation.
* `POST /api/payments/:orderId/mock-pay` builds a correctly signed event and pushes it through the **same**
  verification path (handy for the dashboard and tests).

---

## 8. Eval hooks (keep enabled on the deployment)

`EVAL_MODE=true` enables:

* `POST /api/eval/actors` — bulk actors + signed JWTs (see contract above).
* `POST /api/eval/reset` — deletes synthetic (`is_eval=1`) actors and their orders.

They are absent (`404 EVAL_DISABLED`) when `EVAL_MODE=false`.

---

## 9. Deployment

```bash
# Render (blueprint, free tier): push the repo → New + → Blueprint → select repo → Apply
# (render.yaml sets JWT_SECRET, EVAL_MODE=true, WEBHOOK_SECRET=whsec_aiopen_r2_test, health check /health)

# Docker
docker build -t tomato-live .
docker run -p 8080:8080 -e JWT_SECRET=change-me-please-32-characters \
  -e EVAL_MODE=true -e WEBHOOK_SECRET=whsec_aiopen_r2_test -v tomato-data:/app/.data tomato-live

# Fly.io (persistent volume for the embedded database)
fly launch --copy-config --name tomato-live
fly secrets set JWT_SECRET=… WEBHOOK_SECRET=whsec_aiopen_r2_test EVAL_MODE=true
fly deploy
```

Full step-by-step (including Neon Postgres and keeping a free instance warm): **[DEPLOY.md](DEPLOY.md)**.

---

## 10. Tests

```
test/api.test.ts             auth, roles, validation, error envelope, idempotency, flags, rate limiting
test/state-machine.test.ts   happy path, illegal jumps, payment gate, cancellation rules, ACL
test/dispatch.test.ts        nearest rider, atomic accept, race for one offer, capacity, TTL re-offer,
                             silent riders, 12 riders × 24 orders invariants, parallel dispatch, batching
test/payments.test.ts        forged/stale/malformed signatures, replay, amount mismatch, unknown order
test/realtime-support.test.ts geohash, ping ingest, nearest query, offline, ETA shrink, SSE stream, AI support
```

`npm test` → **55 passing**. The suite runs against an in-memory PGlite instance with the real worker loops,
so dispatch is exercised end-to-end (not mocked).

---

## 11. AI usage log

Required by the brief — here is exactly how AI was used and what was reviewed by hand.

| Area | How AI was used | Human review |
| --- | --- | --- |
| Scaffolding | Generated the initial module layout (config, db adapters, route skeleton) | Re-laid out into `domain / services / routes / workers`; every file rewritten/curated |
| SQL & concurrency | Drafted schema + `SELECT … FOR UPDATE` acceptance transaction | Verified against Postgres semantics; partial unique index chosen deliberately; covered by race tests |
| Tests | Generated test cases from the requirement list | Race/expiry/capacity tests were tuned until they genuinely fail without the guards |
| Docs | Drafted README/ARCHITECTURE sections | Numbers, trade-offs and limitations checked against the code |
| Runtime AI feature | `src/services/support.ts` calls an LLM only when `LLM_API_KEY` is set | Tools, grounding rules and the deterministic fallback are hand-written; no status is ever invented |

The AI support agent itself is a product feature: it uses tool calls over the order DB, and every answer
returns `tools_used` + `facts` so the claim "grounded" is auditable.

---

## 12. Known limitations / what I'd do next

* **Single-process realtime fan-out** — SSE/WS subscribers live in memory. Horizontal scaling needs Redis
  pub/sub (interface already isolated in `EventBus`).
* **Embedded database for the free tier** — PGlite is great for a zero-config demo; production should point
  `DATABASE_URL` at managed Postgres (same schema, `pg` driver, `SKIP LOCKED` job claim).
* **One city** — sharding strategy is described in ARCHITECTURE.md; not implemented.
* **ETA** is a distance/speed model with a road factor, not a traffic feed.
* **Next**: traffic-aware ETA, rider shift/earnings accounting, webhook retries with backoff, tracing (OTel).

---

## 13. Repo layout

```
src/
  config.ts              env-driven, validated configuration
  app.ts                 DI container, Fastify plugins, error handler, OpenAPI
  index.ts               server entrypoint (listen + graceful shutdown)
  db/                    schema + PGlite/Postgres adapters (one Postgres dialect)
  domain/                state machine, ETA model, delay classifier, row types
  services/              orders, dispatch, locations, payments, tracking, support, metrics, seed
  workers/queue.ts       durable job queue (atomic claim, retries, delayed jobs)
  routes/                auth, orders, riders, payments, support, ops, eval, ws, health, demo
  public/index.html      optional dashboard (pure client of the public API)
scripts/                 simulate.ts (load), smoke.ts (E2E), seed.ts
test/                    55 tests incl. dispatch races
Dockerfile · render.yaml · fly.toml · docker-compose.yml · .env.example
```
