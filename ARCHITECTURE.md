# Architecture
```mermaid
flowchart LR
  C[Clients] --> API[Express API]
  API --> PG[(PostgreSQL)]
  API -->|order READY| Q[BullMQ dispatch queue]
  Q --> W[Dispatch worker]
  W --> PG
  W -->|GEOSEARCH| R[(Redis)]
  API -->|location pings| R
  R -->|pub/sub| SSE[SSE gateway] --> C
  P[Payment provider] -->|signed webhook| API
```
One deployable: API, worker, sweeper and SSE gateway share a process.

## Data model
- users (role, location for restaurants, capacity, active_count)
- orders (status, payment_status, rider_id, unique customer + idempotency key)
- offers (PENDING, ACCEPTED, EXPIRED, CANCELLED; one PENDING per order)
- order_events (timeline, used for delay reasons), payment_events (webhook dedup)
- Redis: `riders:geo`, `riders:seen`, `rider:<id>:orders`

## No double assignment
1. Offer and accept lock the order row, then the rider row, in that order (no deadlocks).
2. A partial unique index allows one pending offer per order.
3. A pending offer reserves capacity; `CHECK (active_count <= capacity)` is the final guard.
4. Accept re-checks expiry under the lock, so a late accept gets 409 OFFER_EXPIRED.

Postgres decides; Redis only suggests candidates. A duplicate or stale queue job does nothing.

## Timeouts and recovery
A sweeper reads expired offers from Postgres every second and re-queues the order. It also re-queues
unassigned READY orders every 3 s. A rider who let an offer lapse is skipped for 2 minutes for that order.

## Location scaling
A ping writes only to Redis, never Postgres. 100 riders every 5 s is 20 pings/s.
Next steps at larger scale: split the geo set by city, batch writes, run Redis with replicas.

## Trade-offs and limits
- SSE over WebSocket: tracking is one-way and simpler to run.
- `rider:<id>:orders` is a cache; if Redis is wiped, location events stop for orders already assigned.
- Several API instances would each run a sweeper. This is safe (updates are atomic) but redundant.
- ETA is distance x 1.3 at 5 m/s plus a 2 minute pickup; it ignores traffic and other batched stops.
- Redis needs `maxmemory-policy noeviction` for BullMQ.
