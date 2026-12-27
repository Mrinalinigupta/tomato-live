# Tomato Live

Backend for food order dispatch and live tracking. When food is ready, the nearest free rider gets an offer within a second. An order can never go to two riders, a rider can never go over capacity, and the customer watches the rider move with an ETA.

**Stack:** Node.js 22, Express 5, Redis (GEO, Lua scripts, pub/sub), JWT, Server-Sent Events. One deployable with a background worker. Design decisions are in [ARCHITECTURE.md](ARCHITECTURE.md).

**Live:** https://tomato-live-5o4z.onrender.com (API docs at `/docs`)

## Test logins

`POST /api/auth/login` with one of these. The password is `tomato-demo-1` for all of them. They exist only when `EVAL_HOOKS_ENABLED=true` and hold demo data only.

| Role | Email |
|---|---|
| Customer | `customer@demo.tomato.live` |
| Restaurant | `restaurant@demo.tomato.live` |
| Rider | `rider@demo.tomato.live` |
| Admin | `admin@demo.tomato.live` |

## Feature status

| Requirement | Status |
|---|---|
| M1 Auth, roles, validation, one error format | Done |
| M2 State machine, idempotent creation | Done |
| M3 Rider locations, offline after 60 s | Done, Redis GEO |
| M4 Dispatch, 30 s offers, race safety | Done |
| M5 Live tracking with ETA | Done, SSE |
| M6 Signed payment webhook | Done |
| M7 AI support and delay reasons | Done with tool-backed templates; the LLM path is built and tested against a mock, but no key is set on the live deployment |
| G1 Race tests, G2 simulator | Done: `test/`, `scripts/simulate.js` |
| Bonus: batching, surge, rate limiting | Done |

## Run it

You need Node 22+ and Redis 6.2+.

```bash
docker run -d -p 6379:6379 redis:7   # or a local redis-server
npm install
npm run dev                          # http://localhost:3000/docs
```

```bash
npm test                                                  # integration tests, uses Redis database 15
npm run simulate                                          # 100 riders, 200 orders in 60 s
node scripts/simulate.js http://localhost:3000 100 300 120   # the brief's load
```

Result of the brief's load on one machine with a local Redis: 300 of 300 orders delivered, 0 double assignments, 0 riders over capacity, READY to accepted in 0.6 s (median) and 1.1 s (p95).

**Deploy:** in Render choose New → Blueprint and pick this repo. `render.yaml` creates the web service and Redis.

## Order flow

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

| Move | Who | Condition |
|---|---|---|
| → ACCEPTED | payment webhook, or restaurant | payment has succeeded |
| → READY | restaurant | puts the order on the dispatch queue |
| → PICKED_UP, DELIVERED | the assigned rider | |
| → CANCELLED | customer (before READY), restaurant or admin (before PICKED_UP) | paid orders become `REFUND_DUE` |

A successful payment moves the order to ACCEPTED by itself. The restaurant can still post `ACCEPTED` once as its acknowledgement. Every other illegal move returns `409 ILLEGAL_TRANSITION`.

## API

Interactive docs are at `/docs`, the raw spec at `/openapi.json`. Send `Authorization: Bearer <token>`.

| Endpoint | Purpose |
|---|---|
| `POST /api/auth/register`, `/login` | Accounts for customers, restaurants and riders |
| `POST /api/orders` | Create an order; needs an `Idempotency-Key` header |
| `GET /api/orders`, `GET /api/orders/:id` | Read orders |
| `POST /api/orders/:id/status` | `{"status": "READY"}` |
| `GET /api/orders/:id/track` | Live tracking stream (SSE) |
| `POST /api/riders/:id/location` | `{"lat", "lng"}` every 5 seconds |
| `GET /api/riders/:id/offers` | Open offers |
| `POST /api/riders/:id/offers/:offerId/accept`, `/decline` | Answer an offer |
| `POST /api/payments/webhook` | Signed payment event |
| `POST /api/support/ask` | `{"question", "order_id"?}` |
| `GET /api/ops/delays`, `/ops/orders/:id/delay`, `/ops/surge` | Admin: delay reasons and surge |
| `POST /api/eval/actors` | Test actors, only with `EVAL_HOOKS_ENABLED=true` |

Errors always look like this:

```json
{ "error": { "code": "OFFER_EXPIRED", "message": "The 30 second window has passed, the order moved on" } }
```

### Tracking

```js
const stream = new EventSource(`/api/orders/${id}/track?token=${token}`);
stream.onmessage = (e) => console.log(JSON.parse(e.data));
// {"type":"location","order_id":"...","status":"PICKED_UP","rider":{"id":"...","lat":12.97,"lng":77.59},"eta_seconds":412,...}
```

`type` is `snapshot` (first event), `status`, `rider_assigned` or `location`.

## Configuration

See `.env.example`. Variables are read from the environment; with a `.env` file, run `node --env-file=.env src/server.js`.

| Variable | Default | |
|---|---|---|
| `REDIS_URL` | `redis://127.0.0.1:6379` | |
| `JWT_SECRET`, `WEBHOOK_SECRET` | dev values | required when `NODE_ENV=production` |
| `EVAL_HOOKS_ENABLED` | `false` | turns on `/api/eval/actors` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | none | creates the admin account at startup |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | none, Groq, `llama-3.3-70b-versatile` | optional; any OpenAI-compatible API |
| `OFFER_TTL_MS`, `RIDER_TIMEOUT_MS`, `DISPATCH_RADIUS_M` | 30000, 60000, 5000 | more in `src/config.js` |

## Known limits

- Redis is the only database. On a free plan without persistence, a Redis restart loses data. Orders belong in Postgres next.
- There is no menu service, so item prices come from the request.
- ETA uses straight-line distance × 1.3 at 22 km/h, not real roads or traffic.
- Without `LLM_API_KEY`, support answers come from templates filled by the same tools. The `engine` field says which was used.

## AI usage log

| Tool | Used for |
|---|---|
| Claude (Anthropic) | Architecture, code, tests, simulator and documentation, generated from the project brief |
| Claude (Anthropic) | Running the tests and load simulation, and checking the live deployment |

I set up the repository and the Render deployment, and directed the work.
