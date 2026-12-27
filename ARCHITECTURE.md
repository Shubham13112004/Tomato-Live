# Architecture — Tomato Live

> Goal: hand an order to the nearest free rider within seconds, never twice, never above capacity — and stream
> the ride to the customer with a live ETA. Everything below is implemented; nothing is aspirational unless it
> says so.

---

## 1. Component diagram

```
                          ┌──────────────────────────────────────────────────────────────┐
   customer / restaurant  │                         Fastify HTTP API                     │
   rider / admin / ops    │  auth (JWT) · validation · rate limit · consistent errors    │
        │                 │                                                              │
        ├── POST /api/orders ──────────────► OrderService.create (idempotency tx)         │
        ├── POST /api/orders/:id/status ───► OrderService.transition (state machine)      │
        ├── POST /api/riders/:id/location ─► LocationService.ingest (1 UPSERT + fan-out)  │
        ├── POST /api/riders/:id/offers/:offerId/accept ─► DispatchService.acceptOffer ──┐│
        ├── GET  /api/orders/:id/track ────► TrackingService (SSE) ◄── EventBus ◄──────────┤│
        ├── GET  /ws ──────────────────────► WebSocket gateway     ◄── EventBus            ││
        └── POST /api/payments/webhook ────► PaymentService (HMAC + replay-safe)          ││
                                                                                          ││
                          └──────────────────────────────────────────────────────────────┘│
                                                                                          │
   ┌─────────────────────────────┐        ┌──────────────────────────────┐                │
   │  JobQueue (jobs table)      │        │  DispatchService             │◄───────────────┘
   │  atomic claim, retries,     │───────►│  · nearestRiders(radius)     │
   │  delayed jobs (offer TTL)   │        │  · createOffer (unique live) │
   │  8 in-process consumers     │        │  · acceptOffer (row locks)   │
   └─────────────────────────────┘        │  · sweep (offline, re-drive) │
                                          └──────────────┬───────────────┘
                                                         │
                                          ┌──────────────▼───────────────┐
                                          │ PostgreSQL (or PGlite/WASM)  │
                                          │ orders · offers · riders ·   │
                                          │ jobs · payments · events     │
                                          └──────────────────────────────┘
```

Request path never dispatches. It writes state + enqueues a job. The worker owns all matching decisions.
That is the difference between "it works on my laptop" and "it survives 300 orders in 2 minutes".

---

## 2. Order lifecycle

```
                 payment.succeeded (webhook)
                          │ auto-accept
                          ▼
  PLACED ──accept──► ACCEPTED ──ready──► READY ──pickup──► PICKED_UP ──deliver──► DELIVERED
     │                  │                  │                  │
     └──cancel──────────┴──────────────────┘                  └──cancel (admin)──► CANCELLED
        (customer until READY, restaurant until PICKED_UP, admin always)
```

Legal transitions, allowed roles and per-status timestamps live in **one file**
(`src/domain/orderStateMachine.ts`). Routes cannot write `status` directly; they call
`OrderService.transition`, which:

1. loads the order, checks ownership (restaurant/customer/rider scope),
2. asks the state machine (`409 ILLEGAL_TRANSITION` with `allowed_next`, `403 TRANSITION_FORBIDDEN`),
3. applies the payment gate (`402 PAYMENT_REQUIRED`) when configured,
4. updates with `WHERE id = $1 AND status = $from` (optimistic concurrency → `409 CONCURRENT_MODIFICATION`),
5. appends an immutable `order_events` row and publishes to the bus,
6. enqueues dispatch on `READY`, revokes offers on `CANCELLED`, frees rider capacity on `DELIVERED`.

**Idempotent creation**: `Idempotency-Key` is stored in `idempotency_keys` (`scope = order.create:<customerId>`)
inside the same transaction as the order. Duplicate key + same body hash → the stored response is replayed.
Duplicate key + different body → `422 IDEMPOTENCY_KEY_REUSE`. Two simultaneous duplicates: the `INSERT … ON
CONFLICT DO NOTHING` decides the winner; the loser sees either the stored response or
`409 REQUEST_IN_PROGRESS` (50 ms retry).

---

## 3. Dispatch sequence

```
READY ──enqueue dispatch.order──► worker
                                   │
                                   ├─ readiness & payment re-checked (state may have changed)
                                   ├─ live offer exists? → stop (idempotent)
                                   ├─ surge = f(demand READY, supply online)  → radius × 1.8 max
                                   ├─ candidates = riders in covering geohash cells
                                   │                with last_seen ≥ now-60s, status ≠ OFFLINE,
                                   │                active_orders < capacity, distance ≤ radius,
                                   │                not offered this order in the last 2 min
                                   ├─ none → retry job in 4 s (radius grows with attempts)
                                   └─ tx: order FOR UPDATE → still READY & unassigned?
                                          → INSERT offer (unique live offer per order)
                                          → enqueue offer.expire at expires_at + 250 ms
                                          → publish to rider channel (WS/SSE) + order timeline

accept: tx { offer FOR UPDATE → still OFFERED & unexpired?
             order FOR UPDATE → still READY & rider_id IS NULL?
             rider FOR UPDATE → online? active < capacity?
             UPDATE orders SET rider_id … WHERE rider_id IS NULL
             UPDATE offer ACCEPTED · revoke other offers · rider status BUSY/AVAILABLE
             [bonus] batch a second READY order at the same restaurant within 900 m of the drop
           }
```

### Why this is safe under parallel dispatch

| Risk | Guard |
| --- | --- |
| Two offers for one order | partial unique index `offers(order_id) WHERE status='OFFERED'` |
| Two riders on one order | `UPDATE … WHERE rider_id IS NULL` + `FOR UPDATE` on the order row |
| Rider over capacity | `FOR UPDATE` on the rider row + `COUNT(active orders)` inside the same tx |
| Offer accepted after expiry | expiry job flips status; accept requires `status='OFFERED' AND expires_at > now` |
| Worker dies mid-job | job stays `RUNNING`; `reclaimStuck()` requeues after 60 s; sweeper re-creates missing dispatch jobs |
| Rider goes silent with work | sweeper (every 3 s) marks `OFFLINE`, revokes offers, unassigns un-picked orders, re-dispatches |
| Burst of READY orders | dispatch + expiry are queued jobs; 8 consumers; each order gets at most one live offer |

---

## 4. Data model

```
actors(id, role, name, email, password_hash, is_eval)
  ├─ customers(id, actor_id, lat, lng, address)
  ├─ restaurants(id, actor_id, lat, lng, prep_seconds)
  └─ riders(id, actor_id, capacity, status, lat, lng, geo_cell, last_seen_at)

orders(id, customer_id, restaurant_id, rider_id, status, payment_status, total, items,
       delivery_lat/lng/address, prep_seconds, batch_id, surge_multiplier, dispatch_attempts,
       promised_at, tracking_token, idempotency_key, eval_exempt, created/updated + per-status timestamps)

offers(id, order_id, rider_id, status, distance_m, attempt, expires_at, responded_at, reason)
   └─ UNIQUE (order_id) WHERE status='OFFERED'      ← the no-double-assignment guarantee

order_events(id, order_id, type, from_status, to_status, actor_role, payload, created_at)  ← audit trail
payments(id, order_id, event_id UNIQUE, amount, status, amount_matched)
webhook_events(event_id PK, type, order_id, amount, signature_ts, raw_body, processed_at)  ← replay guard
idempotency_keys(scope, key, request_hash, status_code, response_body)  PK(scope,key)
jobs(id, type, payload, run_at, status, attempts, max_attempts, dedupe_key, locked_by, locked_at)
         └─ UNIQUE (dedupe_key) WHERE status='PENDING'  ← never queue the same dispatch twice
rider_tracks(id, rider_id, lat, lng, recorded_at)        ← sampled trail, pruned hourly
support_logs / delay_classifications                       ← AI support audit trail
```

Conventions that keep the two drivers identical: `BIGINT` epoch-ms timestamps (no timezone math),
`SMALLINT 0/1` instead of booleans, JSON in `TEXT`, no dialect-specific operators.

---

## 5. Location store

* **Write**: one UPSERT per ping (`riders`), plus a geohash-precision-5 cell recomputation. Index
  `riders(geo_cell)` and `riders(status, last_seen_at)`. Trajectory sampling at most every 30 s
  (`rider_tracks`), pruned hourly. 100 riders × 1 ping / 5 s = **20 writes/s**, each ~1 row.
* **Read**: `geo_cell IN (covering cells)` (index scan; ≤ 25 cells for a 12 km radius) → haversine refine →
  in-memory sort. Cost is proportional to riders *near the restaurant*, not fleet size.
* **Offline**: a sweeper compares `last_seen_at` with `RIDER_SILENCE_SECONDS` (60 s) and flips riders to
  `OFFLINE`, then hands their work back to dispatch. A ping instantly restores `AVAILABLE`.
* **Why not Redis GEO?** Same trick, zero extra moving parts. The `LocationService` interface isolates the
  store; swapping in Redis `GEOADD/GEOSEARCH` (or PostGIS `<->`) is a single class, and is the first thing to do
  when a city is sharded across boxes.

---

## 6. ETA model

```
before pickup : travel(rider → restaurant) + max(0, prep_done - now) + travel(restaurant → customer) + 60 s
after pickup  : travel(rider → customer) + 90 s hand-over
travel(d)     : d × 1.35 (road factor) / 6.4 m/s (≈ 23 km/h, dense Indian traffic)
```

ETAs are recomputed on every ping (pushed as `rider_location` + `eta` events) and refreshed every 5 s even
without pings, so a stalled rider visibly degrades the ETA instead of freezing it. `promised_at` is set at
creation (prep + travel) and drives the delay classifier.

---

## 7. Payments

The mock provider signs `"<t>.<raw body>"` with HMAC-SHA256 (`X-Signature: t=…,v1=…`). The handler verifies in
this order: header present → parseable → constant-time digest match over the **raw** bytes → timestamp within
tolerance → JSON shape → order exists → event id unseen → amount policy. Only then does it mark the order
`PAID` (single `UPDATE`), record the payment and auto-accept. Everything happens in one transaction; the
`webhook_events` primary key makes the whole thing idempotent under retries.

`PAYMENT_GATE` decides where payment bites: `accept` (default, "only accept the order after payment succeeds"),
`dispatch`, or `off`. Eval-harness orders are exempt so a dispatch benchmark is not blocked by payment.

---

## 8. AI support (grounded by construction)

```
question ──► intent (where / why late) ──► tool planner
                                             ├─ get_order
                                             ├─ get_eta
                                             ├─ get_rider_location
                                             ├─ get_dispatch_state
                                             ├─ get_order_timeline
                                             └─ classify_delay
                        tool output (JSON) ──► renderer ──► answer + facts + tools_used
```

* Access is checked **before** any tool runs; an order the caller cannot see yields
  `grounded:false, status:null, tools_used:[]`.
* The deterministic renderer (always available) and the optional LLM planner receive the *same* tool output;
  the LLM is instructed to answer only from it and is bypassed on error. Neither can fetch a status directly.
* Delay classification is a rule engine with explicit evidence (`accept_delay_seconds`, `offers_expired`,
  `surge_multiplier`, …) so ops can audit each call. An LLM may re-word it, never replace it.
* Transcripts and classifications are persisted (`support_logs`, `delay_classifications`).

---

## 9. Trade-offs and limits

| Decision | Why | Cost / what I'd change |
| --- | --- | --- |
| DB-backed queue instead of Redis/BullMQ | one deployable, transactional enqueue with the order write, no extra service on a free tier | polling adds ~75 ms latency; Redis + BRPOP would cut that and is a drop-in behind `JobQueue` |
| Embedded PGlite by default | zero-config deploy that still runs real Postgres SQL | single connection, serialised writes; switch to managed Postgres via `DATABASE_URL` |
| In-memory `EventBus` | simplest correct fan-out for one instance | needs Redis pub/sub for multi-instance (interface is ready) |
| Geohash cell index instead of PostGIS | no extension required, 20 writes/s is trivial | cell-size tuning per city density |
| Optimistic `WHERE status = $from` transitions | no long-lived locks on read paths | caller must retry on `409 CONCURRENT_MODIFICATION` |
| Opportunistic batching at accept time (opt-in, default off) | keeps the offer model simple (one offer = one order) and never hides work from a rider client | a true route optimiser would batch at dispatch time and re-sequence pickups; enable with `BATCH_ENABLED=true` |
| Payment exempt in eval mode | keeps dispatch benchmarks honest | documented; production default is `PAYMENT_GATE=accept` |

**Scaling story (documented, not built):** N stateless API instances + N workers; Postgres as the source of
truth; job claim uses `FOR UPDATE SKIP LOCKED` on real Postgres; Redis for pub/sub and GEO; partition riders
and location writes by city cell range; keep offers in Postgres for the unique-index guarantee.
