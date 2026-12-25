# Tomato Live
Order dispatch and live tracking backend. Node, Express, PostgreSQL, Redis (GEO + pub/sub), BullMQ.

## Run
    cp .env.example .env      # set JWT_SECRET and ADMIN_PASSWORD
    docker compose up --build
API docs: http://localhost:3000/docs

Without Docker: start Postgres and Redis, `npm ci`, export the variables in `.env.example`, `npm start`.
Tests (server running, ENABLE_EVAL=true): `npm test`. Load: `npm run simulate`.

## Test logins
Admin: ADMIN_EMAIL / ADMIN_PASSWORD from the environment. TODO: after deploying, register one customer,
restaurant and rider with `POST /api/auth/register` and list them here.

## Request shapes
- Order: `{"restaurant_id","items":[{"name","price","qty"}],"dropoff":{"lat","lng"}}` (dropoff optional)
- Status: `{"status":"ACCEPTED"}`; location: `{"lat","lng"}`
- Payment `amount` must equal the order `total`.

## Live tracking (SSE)
`GET /api/orders/:id/track` with a Bearer header, or `?token=` for browser EventSource.
Events: `snapshot` (on connect), `status`, `location` (`lat`, `lng`, `eta_seconds`).

## Feature status
| Item | Status |
|---|---|
| Auth, state machine, idempotency, webhook | Done, covered by the test |
| Dispatch and capacity | Done, covered by the test and simulator |
| Live tracking, ETA | Done, straight-line estimate with no traffic data |
| AI support | Tool calling with a template fallback; model path not yet tested with a real key |
| Bonus: rate limiting | On register, login and support |
| Batching, surge | Riders can carry 2 orders; no route-aware batching or surge |
| Race integration tests (G1), simulator (G2) | Done |

## AI usage log
- 21 Dec: the first version of the code, tests and docs was generated with Claude (Anthropic) from the
  problem statement. TODO: record what you reviewed, changed and tested yourself.
