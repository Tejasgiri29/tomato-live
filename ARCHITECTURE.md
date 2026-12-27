# Architecture

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  R[Restaurant] -->|status| API
  D[Rider] -->|ping every 5 s, accept| API
  P[Payment provider] -->|signed webhook| API
  subgraph App[One Node.js process]
    API[HTTP API]
    W[Dispatch worker]
    L[Location grid index]
    S[SSE gateway]
    B((Event bus))
  end
  API -->|insert job| DB[(PostgreSQL)]
  W -->|claim job, SKIP LOCKED| DB
  API --> L
  W -->|nearest riders| L
  L -->|bulk upsert every 5 s| DB
  API --> B --> S -->|SSE| C
  API -->|tool calls| LLM[LLM]
```

## Modules (`src/modules`)

`orders` (state machine, idempotency, ETA), `queue` (job queue), `dispatch` (offers, accept),
`locations` (geo index), `tracking` (SSE), `payments` (webhook), `support` (AI), `actors` (users).

## Data model

| Table | Key columns | Important constraint |
|---|---|---|
| users | role, lat, lng, capacity | unique email |
| orders | status, payment_status, rider_id, total | unique (customer_id, idempotency_key) |
| offers | order_id, rider_id, status, expires_at | one PENDING and one ACCEPTED per order (partial unique indexes) |
| jobs | type, ref, run_at | claimed with FOR UPDATE SKIP LOCKED |
| order_events | order_id, type, at | history for tracking and delay reasons |
| rider_locations | rider_id, lat, lng, updated_at | latest position only |
| payment_events | id | primary key blocks replays |

## Order states

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. Cancel: customer from PLACED; restaurant from
PLACED/ACCEPTED; admin from PLACED/ACCEPTED/READY. ACCEPTED requires payment.

## Preventing double assignment

1. Dispatch locks the order row and creates at most one pending offer.
2. It locks the rider row (`SKIP LOCKED`) and recounts load = active orders + pending offers.
3. Accept locks order, then rider, then offer, and re-checks status, expiry and capacity.
4. Partial unique indexes enforce the order rules even if the code had a bug.

A late accept gets `409 OFFER_EXPIRED`, decided by the database clock, even if the expiry job has not run.

## Location writes

A ping updates a grid of about 1.1 km cells in memory and does no database work. Changed riders are
written in one bulk upsert every 5 seconds, so database writes do not grow with ping frequency.
Nearest-rider search reads only the cells overlapping the radius. On restart the index reloads from the database.

## Queue

Status READY inserts a job in the same transaction. The worker deletes and handles a job in one
transaction, so a crash returns it to the queue. Offer expiry is a delayed job. A sweep on startup and
when a rider comes online requeues stranded orders. Dispatch stops retrying 30 minutes after READY
(until a rider comes online or the server restarts).

## Trade-offs

| Choice | Why | Cost / next step |
|---|---|---|
| Postgres queue, no Redis | one service, job saved atomically with the order | lower throughput; BullMQ or SQS at scale |
| In-memory geo index | very cheap writes and reads | single instance; Redis GEO to scale out |
| In-process event bus | simple | Redis pub/sub for several instances |
| SSE, not WebSocket | updates only flow to the customer | no client messages |
| Straight-line distance ×1.3 at 20 km/h | no paid maps API | use a routing engine |
| Pending offers count against capacity | accept cannot overbook | a slot is held up to 30 s |

## Scaling to more riders

100,000 riders at one ping per 5 s is 20,000 writes per second. Move positions to Redis GEO
(`GEOADD` / `GEOSEARCH`) partitioned by city, use Redis pub/sub for tracking, run API instances behind a
load balancer and dispatch workers separately. The locking in Postgres stays the same.
