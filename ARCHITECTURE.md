# Architecture

```mermaid
flowchart LR
  C[Customer / Restaurant] -->|orders, status| API[Order API]
  P[Payment provider] -->|signed webhook| API
  R[Rider app] -->|ping every 5 s| LOC[Location ingestion]
  R -->|accept / decline| API
  API -->|READY: add to queue| Q[(dispatch:queue)]
  Q --> W[Dispatch worker]
  LOC --> G[(riders:geo + riders:seen)]
  W -->|nearest free rider| G
  W -->|offer| O[(offers)]
  API & LOC -->|publish| PS[(Redis pub/sub)]
  PS --> RT[SSE gateway] --> C
```

One Node process runs the API, the worker and the SSE gateway. They share nothing in memory that matters: all state is in Redis, so more copies can run side by side.

| File | Job |
|---|---|
| `src/scripts.js` | Lua scripts: every rule that must hold under concurrency |
| `src/orders.js` | State machine, idempotent creation |
| `src/dispatch.js` | Queue worker, radius, surge |
| `src/riders.js` | Pings, offers, offline sweep |
| `src/realtime.js` | Pub/sub to SSE |
| `src/payments.js` | Webhook signature and processing |
| `src/support.js` | Support tools, optional LLM, delay reasons |

## Data model

| Redis key | Type | Holds |
|---|---|---|
| `user:{id}` | hash | role, name, location, rider capacity, password hash |
| `email:{email}` | string | user id |
| `order:{id}` | hash | status, payment status, total, items, pickup, drop, rider, timestamps |
| `order:{id}:events` | list | timeline of everything that happened |
| `order:{id}:tried` | set | riders already asked in this round |
| `offer:{id}` | hash | order, rider, status, expiry |
| `rider:{id}:orders` | set | active orders |
| `rider:{id}:offers` | sorted set | open offers by expiry |
| `rider:{id}:loc` | hash | latest position and time |
| `riders:geo` | geo | position of every online rider |
| `riders:seen` | sorted set | last ping time per rider |
| `dispatch:queue` | sorted set | orders waiting, by due time |
| `idem:{customer}:{key}` | hash | body hash and order id |
| `payevent:{id}` | string | processed payment event |

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| Redis as the only store | One place for atomic dispatch rules, fast | Weaker durability than Postgres |
| One offer at a time | Simple, no riders racing each other | A silent rider costs up to 30 seconds |
| SSE, not WebSocket | Simple, reconnects by itself | One direction only |
| One deployable | Easy to run and deploy | API and worker share one CPU |
| Polling every 100 ms | Crash-safe with a plain sorted set | A few idle Redis calls per second |

## Why Redis with Lua

Dispatch needs three things at the same moment: who is near, who has room, and is this order still free. If those are separate queries, two workers can both read "free" and both assign. Redis runs a Lua script from start to finish with nothing in between, so the check and the write are one step. Redis GEO also gives the nearest-rider search in the same place.

The cost is durability: Redis is weaker than Postgres for keeping orders forever. See "Next".

## Dispatch

1. The restaurant sets READY. The `transition` script changes the status and adds the order to `dispatch:queue`, a sorted set scored by "when to work on this". The HTTP request ends there.
2. The worker polls every 100 ms and takes due orders with `claimJobs`. Taking a job moves its score 10 seconds ahead instead of deleting it. If the worker crashes, the job becomes due again.
3. `dispatchOrder` searches riders by distance. It skips riders who are silent, full, or already asked. It writes one offer and sets the job's next due time to the offer's expiry.
4. If the rider accepts, the job leaves the queue. If 30 seconds pass, the job comes due, the offer becomes EXPIRED, and the next rider is asked.
5. If every free rider nearby was already asked, a new round starts. Each miss also widens the radius by 1 km, from 5 km up to 8 km.

### How double assignment is prevented

`rider_id` is written in exactly one place, the `acceptOffer` script. In one atomic step it checks that:

- the offer belongs to this rider, is still PENDING and has not expired
- the order is READY and has no rider
- the rider holds fewer orders than their capacity

An order also has at most one open offer at a time, so normally nobody even competes. The check in `acceptOffer` is the real guarantee; the single offer is the first line.

**Capacity:** an open offer reserves a slot. The dispatcher counts active orders + open offers, so a rider with capacity 2 never has more than 2 in total. `acceptOffer` checks again.

### When a rider accepts after the timeout

They get `409 OFFER_EXPIRED` and nothing changes. The script compares the expiry with the current time, so this is true even if the worker has not marked the offer as expired yet. If the same order is offered to them again later, that is a new offer with a new id. Accepting the same offer twice in time returns the same success, so a retry after a lost response is safe.

## Locations

A ping runs one script with three small writes: `GEOADD` (position), `ZADD` (last seen) and `HSET` (latest location). Each overwrites the old value, so memory grows with riders, not with pings.

**How it scales:** 10,000 riders every 5 seconds is 2,000 pings per second, a few simple commands each. One Redis primary can normally handle that; I have not load-tested that level. After that, split the geo key by city or zone, because an order only needs riders from its own area. Location history, if needed, should go to a stream and be written in batches.

**Offline:** a rider is available only if the last ping is under 60 seconds old. The dispatcher checks this on every search, so the rule is exact. A sweep every 5 seconds removes silent riders from the index.

## Live tracking

A ping publishes one event for each active order of that rider. Each process subscribes only to orders someone is watching. The gateway subscribes first and then sends a snapshot, so no event is lost between the two, and a reconnect always starts with the current state. SSE was chosen over WebSocket because data only flows one way and browsers reconnect by themselves.

ETA = remaining kitchen time + rider to restaurant + 2 minutes handover + restaurant to customer. After pickup it is only rider to customer. It is recalculated on every ping.

## Payments

1. HMAC-SHA256 over `<t>.<raw body>`, compared in constant time. The raw bytes are used because re-serialised JSON may differ.
2. `t` must be within 5 minutes. It is part of the signed text, so an old request cannot be given a new time.
3. The amount must equal the order total.
4. The event id and the order change are saved in one script. A repeated event returns 200 with `duplicate: true` and changes nothing, which stops the provider from retrying.

The restaurant's ACCEPTED is refused with `409 PAYMENT_REQUIRED` until the order is paid. A payment for a cancelled order is marked `REFUND_DUE`.

## Idempotent orders

The key is stored per customer together with a hash of the body, in the same script that creates the order. Same key and body returns the first order. Same key with another body returns 409.

## AI support

The answer is built from three tools: `get_order_status`, `get_delay_reason` and `get_order_timeline`. They run with the caller's permissions, and the server fixes the order id, so a prompt cannot reach someone else's order.

With an LLM key, the model writes the answer from tool results. The server then checks the text: it must contain the real status and must not claim another one. If the check fails, or the model is down, the customer gets a template filled with the same data. `status` in the response always comes from the database.

Delay reasons for ops use rules, not a model. Each stage (kitchen, finding a rider, pickup, ride) has a time allowance, and the stage furthest over it is the reason. The same order always gets the same reason.

## Bonus features

- **Batching:** if a rider is already collecting from the same restaurant and the drops are within 1.5 km, that rider counts as 500 m closer.
- **Surge:** surge = waiting orders / online riders. From 1.5 upwards, dispatch searches the full 8 km at once.
- **Rate limiting:** counters in Redis, so limits hold across instances. Support is 60 per minute per user, the API 1000 per 10 seconds per user.

## Next

- Postgres as the permanent store for orders and payments, with Redis kept for dispatch and location.
- Take an order back from a rider who goes offline before pickup. Today it stays with them and shows as `RIDER_OFFLINE`.
- Road-based ETA from a routing engine, learning from finished deliveries.
- The Lua scripts build their own key names, so they need one Redis primary. Redis Cluster would need keys tagged by zone.
