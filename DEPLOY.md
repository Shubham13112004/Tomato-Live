# Deployment

The service is a single stateless HTTP process + worker loops. It needs **no external services**: the database
defaults to embedded PGlite (Postgres via WASM). Point `DATABASE_URL` at managed Postgres when you want durable,
horizontally scalable storage.

Two honest options:

| Option | Best for | Cold start | Data durability |
| --- | --- | --- | --- |
| **Render free (Docker)** | "works right now, graded for weeks" | ~30-60 s after 15 min idle | ephemeral disk → resets on redeploy/restart |
| **Fly.io + volume** | always-on with persistent data | none (min 1 machine) | durable volume |
| **Render + Neon Postgres** | persistence without a volume | same as Render | durable (managed) |

The grader probes endpoints, so a cold start must be handled: the app boots, seeds demo actors and repo data in
< 3 s, and `render.yaml` already runs `SEED_DEMO=true`. **Keep the first request warm** — see §5.

---

## 1. Render (recommended, ~3 minutes)

1. Push this repository to GitHub (public).
2. <https://dashboard.render.com> → **New +** → **Blueprint** → select the repo → **Apply**.
   `render.yaml` creates one Docker web service named `tomato-live` with the correct env vars
   (`JWT_SECRET` generated, `EVAL_MODE=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, health check `/health`).
3. When the deploy turns green, open:
   * `https://tomato-live.onrender.com/health` → `{"status":"ok",…}`
   * `https://tomato-live.onrender.com/docs` → Swagger UI
   * `https://tomato-live.onrender.com/` → dashboard
4. Verify the contract end-to-end:
   ```bash
   npm run smoke -- --base-url https://tomato-live.onrender.com
   ```
   (or `BASE_URL=… npm run smoke`)

**Manual setup instead of a blueprint:** New + → Web Service → Docker → repo → Dockerfile → Plan *Free* →
Region *Singapore* → Health check path `/health` → add the env vars from `.env.example` (at minimum
`JWT_SECRET`, `EVAL_MODE=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`).

### Optional: durable Postgres (Neon free tier)

1. <https://neon.tech> → new project → copy the **connection string** (append `?sslmode=require`).
2. Render → your service → **Environment** → add `DATABASE_URL = postgres://…`.
3. Manual deploy. On boot the app creates the schema (`CREATE TABLE IF NOT EXISTS …`) and seeds.

The schema is plain Postgres, so the same URL works on Supabase, Render Postgres, RDS, or a local `postgres:16`.

---

## 2. Fly.io (always-on, persistent volume)

```bash
fly launch --copy-config --name tomato-live --region sin   # uses fly.toml + Dockerfile
fly volumes create tomato_data --size 1 --region sin
fly secrets set JWT_SECRET="$(openssl rand -hex 32)" \
                WEBHOOK_SECRET=whsec_aiopen_r2_test \
                EVAL_MODE=true
fly deploy
fly open /docs
```

`min_machines_running = 1` keeps one machine hot (no cold starts) and the mounted volume at `/app/.data` keeps
the embedded database across deploys.

---

## 3. Docker / VPS

```bash
docker build -t tomato-live .
docker run -d --name tomato-live -p 80:8080 \
  -e NODE_ENV=production \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e WEBHOOK_SECRET=whsec_aiopen_r2_test \
  -e EVAL_MODE=true \
  -v tomato-data:/app/.data \
  --restart unless-stopped \
  tomato-live
```

Or `docker compose up --build` (add `--profile postgres` to run against a Postgres container).

---

## 4. Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Render/Fly inject their own port; keep `0.0.0.0` |
| `DATABASE_URL` | — | unset → embedded PGlite in `PGLITE_DIR` |
| `PGLITE_DIR` | `.data/pglite` | mounted volume path for persistence |
| `JWT_SECRET` | dev fallback | **required** when `NODE_ENV=production` (≥ 16 chars) |
| `JWT_EXPIRES_IN` | `12h` | access-token TTL |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for `/api/payments/webhook` |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | replay window for `t=<unix>` |
| `EVAL_MODE` | `true` | exposes `/api/eval/*` (keep on for grading) |
| `SEED_DEMO` | `true` | seeds demo actors/orders on boot |
| `DEMO_PASSWORD` | `Password123!` | password for the demo accounts |
| `PAYMENT_GATE` | `accept` | `accept` \| `dispatch` \| `off` |
| `AUTO_ACCEPT_AFTER_PAYMENT` | `true` | paid order → `ACCEPTED` automatically |
| `OFFER_TTL_SECONDS` | `30` | offer timeout before re-offer |
| `RIDER_SILENCE_SECONDS` | `60` | ping gap that marks a rider offline |
| `DISPATCH_RADIUS_M` | `5000` | base matching radius (surge can widen it 1.8×) |
| `BATCH_ENABLED` / `SURGE_ENABLED` | `true` | bonus features |
| `RATE_LIMIT_ENABLED` | `true` | per-actor token bucket, `RATE_LIMIT_PER_MINUTE` |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | — | optional LLM for the support agent; deterministic fallback without it |
| `LOG_LEVEL` | `info` | pino level |

---

## 5. Keeping the free instance warm (until 31 Jan)

Render suspends a free instance after ~15 min without traffic. Three layers, use at least one:

1. **Built-in**: the app's own scheduler pings its public URL every 5 minutes when `KEEPALIVE_URL` is set
   (no extra service needed; a self-ping is enough to reset Render's idle timer).
   ```
   KEEPALIVE_URL = https://tomato-live.onrender.com/health
   ```
2. **GitHub Actions cron** (`.github/workflows/keepalive.yml`) — set the repo variable
   `LIVE_URL=https://tomato-live.onrender.com` and it pings every 10 minutes.
3. Any external monitor (UptimeRobot, BetterStack) hitting `/health` every 5 minutes.

Also deploy 1-2 minutes *before* you submit, so the first cold start is already paid for.

---

## 6. Post-deploy verification checklist

```bash
BASE=https://tomato-live.onrender.com

curl -fsS $BASE/health
curl -fsS $BASE/docs/json | head -c 200

# eval actors (grader contract)
curl -fsS -X POST $BASE/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":19.076,"lng":72.8777},"rider_capacity":2}'

# full contract + SSE + webhooks
npm run smoke -- --base-url $BASE

# dispatch invariants under load (100 riders / 300 orders, ~2 minutes)
npm run simulate -- --base-url $BASE --riders=100 --orders=300
```

Expected: `/health` 200, 12 documented endpoints in `/docs/json`, eval actors return JWTs, smoke script exits
`0`, simulator prints `DOUBLE ASSIGNMENTS 0` / `CAPACITY VIOLATIONS 0`.

---

## 7. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `502` on first request after idling | free-tier cold start; wait 30-60 s, then add `KEEPALIVE_URL` |
| `JWT_SECRET must be set in production` | set the env var (≥16 chars) |
| Data resets after redeploy on Render | expected with the ephemeral disk; attach `DATABASE_URL` (Neon) or use Fly with a volume |
| `ECONNREFUSED` to the database | `DATABASE_URL` wrong or Postgres unreachable; unset it to fall back to PGlite |
| Webhook `400 INVALID_SIGNATURE` | sign `"<t>.<raw body>"` with `WEBHOOK_SECRET`, header `t=<t>,v1=<hex>`; timestamps must be within tolerance |
| SSE stream cut by a proxy | the server sends `: keepalive` every 15 s; ensure proxy idle timeout ≥ 60 s |
