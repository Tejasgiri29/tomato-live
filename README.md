# Tomato Live

Order dispatch and live tracking backend: Node.js, Express, PostgreSQL. One deployable.

- Live URL: https://tomato-live-auhb.onrender.com
- API docs: `/docs` (OpenAPI JSON at `/openapi.json`)
- Design: [ARCHITECTURE.md](ARCHITECTURE.md)

## Setup

Needs Node.js 20+ and a PostgreSQL 13+ database (a free Neon database works).

```bash
npm install
cp .env.example .env     # Windows PowerShell: copy .env.example .env
# fill in DATABASE_URL, JWT_SECRET, PAYMENT_WEBHOOK_SECRET
npm start                # tables and demo users are created automatically
npm test                 # integration tests (use a non-production database)
npm run simulate         # 200 orders, 100 moving riders, against a running server
```

## Test logins

Password for all: `Demo@1234` (override with `DEMO_PASSWORD`)

| Role | Email |
|---|---|
| Customer | customer@demo.test |
| Restaurant | restaurant@demo.test |
| Rider | rider@demo.test |
| Admin | admin@demo.test |

## Try the whole flow

1. `POST /api/auth/login` as customer, restaurant and rider (keep the tokens).
2. `GET /api/restaurants`, then `POST /api/orders` with an `Idempotency-Key` header.
3. `POST /api/payments/mock` with `{"order_id": "..."}` (mock provider).
4. Rider: `POST /api/riders/{id}/location` near the restaurant (demo restaurant: 12.975, 77.599).
5. Restaurant: `POST /api/orders/{id}/status` with `ACCEPTED`, then `READY`.
6. Rider: `GET /api/riders/{id}/offers`, then accept within 30 seconds.
7. Customer: `curl -N "$URL/api/orders/{id}/track?token=$TOKEN"`
8. Rider: status `PICKED_UP`, then `DELIVERED`.

## Realtime channel

`GET /api/orders/{id}/track` is Server-Sent Events (owner customer or admin; Bearer header or `?token=`).
Events `snapshot`, `status`, `location`; each carries `order_id`, `status`, `rider_location`, `eta_seconds`.

## AI support

`POST /api/support/ask` with `{"question": "...", "order_id": "optional"}`. The model can only read data through
`get_order_status`, `get_order_timeline` and `get_delay_reason`. The response has `source: "llm"` or `"rules"`;
rules are used when no key is set, the model fails, or its answer contradicts the real status.
Ops delay classification: `GET /api/admin/delays`.

## Feature status

| Item | Status |
|---|---|
| M1 Auth, roles, validation, one error format | Done |
| M2 State machine, idempotent order creation | Done |
| M3 Location store, offline after 60 s | Done |
| M4 Dispatch, 30 s offers, concurrency safety | Done |
| M5 Live tracking (SSE) with ETA | Done (straight-line ETA estimate) |
| M6 Signed, idempotent payment webhook | Done |
| M7 Grounded AI support and delay reasons | Done |
| G1 Race tests | Done (`tests/api.test.js`) |
| G2 Simulator | Done (`scripts/simulate.js`) |
| Bonus: batching (same restaurant, drops within 1.5 km), `GET /api/riders/{id}/route` | Done |
| Bonus: rate limiting (auth per IP, support per user) | Done |
| Bonus: surge-aware assignment | Not done |

## Known limits

- Run a single instance: the location index and live events are in memory.
- Item prices come from the request. A real system would read them from a restaurant menu.
- No frontend; the API is the product.

## AI usage log

| Tool | Used for |
|---|---|
| Claude (Anthropic) | Generated the initial design, application code, tests, simulator and documentation from the problem statement, and ran the tests |
| Me | Accounts, configuration, deployment, review of the code |
| Groq LLM (runtime) | Words the support answers from tool results |
