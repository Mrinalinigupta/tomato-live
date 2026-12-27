// Lua scripts. Redis executes one script at a time, start to finish, so every
// check-then-write below is a single atomic step even with many workers.
// Keys are built inside the scripts, so this needs a single Redis primary (not Cluster).

const helpers = `
local function log_event(order_id, now, type, actor, detail)
  local key = 'order:' .. order_id .. ':events'
  redis.call('RPUSH', key, cjson.encode({type = type, at = tonumber(now), actor = actor, detail = detail}))
end
-- Rough metres between two points; accurate enough inside one city.
local function metres(lat1, lng1, lat2, lng2)
  local x = math.rad(lng2 - lng1) * math.cos(math.rad((lat1 + lat2) / 2))
  local y = math.rad(lat2 - lat1)
  return math.sqrt(x * x + y * y) * 6371000
end
`;

export const scripts = {
  // Create an order once per (customer, Idempotency-Key).
  // ARGV: idemKey, requestHash, orderId, customerId, now, ttl, field, value, ...
  createOrder: `${helpers}
    local existing = redis.call('HMGET', ARGV[1], 'hash', 'order_id')
    if existing[1] then
      if existing[1] ~= ARGV[2] then return {'CONFLICT', existing[2]} end
      return {'REPLAY', existing[2]}
    end
    local id, now, ttl = ARGV[3], ARGV[5], tonumber(ARGV[6])
    redis.call('HSET', ARGV[1], 'hash', ARGV[2], 'order_id', id)
    redis.call('EXPIRE', ARGV[1], ttl)
    for i = 7, #ARGV, 2 do redis.call('HSET', 'order:' .. id, ARGV[i], ARGV[i + 1]) end
    redis.call('EXPIRE', 'order:' .. id, ttl)
    log_event(id, now, 'PLACED', ARGV[4])
    redis.call('EXPIRE', 'order:' .. id .. ':events', ttl)
    local restaurant = redis.call('HGET', 'order:' .. id, 'restaurant_id')
    for _, user in ipairs({ARGV[4], restaurant}) do
      local list = 'user:' .. user .. ':orders'
      redis.call('LPUSH', list, id)
      redis.call('LTRIM', list, 0, 199)
      redis.call('EXPIRE', list, ttl)
    end
    redis.call('ZADD', 'orders:recent', now, id)
    redis.call('ZREMRANGEBYRANK', 'orders:recent', 0, -2001)
    return {'CREATED', id}
  `,

  // Compare-and-set on the status, plus the side effects of that transition.
  // ARGV: orderId, from, to, actorId, now, riderOnly('1'/'0'), reason
  transition: `${helpers}
    local id, from, to, actor, now = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
    local key = 'order:' .. id
    local o = redis.call('HMGET', key, 'status', 'rider_id', 'payment_status', 'offer_id')
    if o[1] ~= from then return 'STALE' end
    if to == 'ACCEPTED' and o[3] ~= 'PAID' then return 'UNPAID' end
    if ARGV[6] == '1' and o[2] ~= actor then return 'NOT_ASSIGNED' end
    redis.call('HSET', key, 'status', to, string.lower(to) .. '_at', now)
    if to == 'READY' then
      redis.call('ZADD', 'dispatch:queue', now, id)
    elseif to == 'DELIVERED' then
      redis.call('SREM', 'rider:' .. o[2] .. ':orders', id)
    elseif to == 'CANCELLED' then
      redis.call('ZREM', 'dispatch:queue', id)
      if ARGV[7] ~= '' then redis.call('HSET', key, 'cancel_reason', ARGV[7]) end
      if o[3] == 'PAID' then redis.call('HSET', key, 'payment_status', 'REFUND_DUE') end
      if o[2] then redis.call('SREM', 'rider:' .. o[2] .. ':orders', id) end
      if o[4] then
        local rider = redis.call('HGET', 'offer:' .. o[4], 'rider_id')
        if rider then redis.call('ZREM', 'rider:' .. rider .. ':offers', o[4]) end
        if redis.call('HGET', 'offer:' .. o[4], 'status') == 'PENDING' then
          redis.call('HSET', 'offer:' .. o[4], 'status', 'REVOKED')
        end
      end
    end
    log_event(id, now, to, actor, ARGV[7] ~= '' and ARGV[7] or nil)
    return 'OK'
  `,

  // Record a payment event once. The event id and the order change commit together.
  // ARGV: eventId, orderId, now, ttl
  applyPayment: `${helpers}
    local event_key, key = 'payevent:' .. ARGV[1], 'order:' .. ARGV[2]
    if redis.call('EXISTS', event_key) == 1 then return 'DUPLICATE' end
    local o = redis.call('HMGET', key, 'status', 'payment_status')
    if not o[1] then return 'NOT_FOUND' end
    redis.call('SET', event_key, ARGV[2], 'EX', ARGV[4])
    if o[2] ~= 'PENDING' then return 'ALREADY_PAID' end
    if o[1] == 'CANCELLED' then
      redis.call('HSET', key, 'payment_status', 'REFUND_DUE')
      log_event(ARGV[2], ARGV[3], 'REFUND_DUE', 'payments')
      return 'REFUND_DUE'
    end
    redis.call('HSET', key, 'payment_status', 'PAID', 'paid_at', ARGV[3])
    log_event(ARGV[2], ARGV[3], 'PAID', 'payments')
    redis.call('HSET', key, 'status', 'ACCEPTED', 'accepted_at', ARGV[3])
    log_event(ARGV[2], ARGV[3], 'ACCEPTED', 'payments')
    return 'PAID'
  `,

  // One rider ping: overwrite the latest position. Returns the rider's active orders.
  // ARGV: riderId, lat, lng, now
  riderPing: `
    redis.call('GEOADD', 'riders:geo', ARGV[3], ARGV[2], ARGV[1])
    redis.call('ZADD', 'riders:seen', ARGV[4], ARGV[1])
    redis.call('HSET', 'rider:' .. ARGV[1] .. ':loc', 'lat', ARGV[2], 'lng', ARGV[3], 'at', ARGV[4])
    return redis.call('SMEMBERS', 'rider:' .. ARGV[1] .. ':orders')
  `,

  // Remove riders whose last ping is older than the cutoff. ARGV: cutoff
  sweepOffline: `
    local gone = redis.call('ZRANGEBYSCORE', 'riders:seen', '-inf', '(' .. ARGV[1], 'LIMIT', 0, 500)
    for _, rider in ipairs(gone) do
      redis.call('ZREM', 'riders:seen', rider)
      redis.call('ZREM', 'riders:geo', rider)
    end
    return gone
  `,

  // Take due orders off the queue under a lease: the score moves into the future
  // instead of being deleted, so if this worker crashes the job comes back by itself.
  // ARGV: now, leaseMs, max
  claimJobs: `
    local ids = redis.call('ZRANGEBYSCORE', 'dispatch:queue', '-inf', ARGV[1], 'LIMIT', 0, ARGV[3])
    for _, id in ipairs(ids) do redis.call('ZADD', 'dispatch:queue', ARGV[1] + ARGV[2], id) end
    return ids
  `,

  // Offer one READY order to the best rider.
  // ARGV: orderId, offerId, now, offerTtl, radius, riderTimeout, batchBonus, batchDropRadius, retryMs
  dispatchOrder: `${helpers}
    local id, offer_id, now = ARGV[1], ARGV[2], tonumber(ARGV[3])
    local key, tried = 'order:' .. id, 'order:' .. id .. ':tried'
    local o = redis.call('HMGET', key, 'status', 'rider_id', 'offer_id',
      'pickup_lat', 'pickup_lng', 'drop_lat', 'drop_lng', 'restaurant_id')
    if o[1] ~= 'READY' or o[2] then
      redis.call('ZREM', 'dispatch:queue', id)
      return {'DONE'}
    end
    if o[3] then
      local current = redis.call('HMGET', 'offer:' .. o[3], 'status', 'expires_at', 'rider_id')
      if current[1] == 'PENDING' then
        if tonumber(current[2]) > now then
          redis.call('ZADD', 'dispatch:queue', current[2], id)
          return {'WAITING'}
        end
        -- Nobody answered in time: close this offer and move on to the next rider.
        redis.call('HSET', 'offer:' .. o[3], 'status', 'EXPIRED')
        redis.call('ZREM', 'rider:' .. current[3] .. ':offers', o[3])
        redis.call('HINCRBY', key, 'offers_expired', 1)
        log_event(id, now, 'OFFER_EXPIRED', current[3])
      end
    end

    local near = redis.call('GEOSEARCH', 'riders:geo', 'FROMLONLAT', o[5], o[4],
      'BYRADIUS', ARGV[5], 'm', 'ASC', 'COUNT', 200, 'WITHDIST')
    local best, best_score, best_dist, best_batched, skipped = nil, nil, nil, false, false
    for _, entry in ipairs(near) do
      local rider, dist = entry[1], tonumber(entry[2])
      -- Riders come back nearest first, and batching can only win by the bonus.
      if best and dist - tonumber(ARGV[7]) >= best_score then break end
      local seen = tonumber(redis.call('ZSCORE', 'riders:seen', rider) or 0)
      if now - seen < tonumber(ARGV[6]) then
        local offers_key, orders_key = 'rider:' .. rider .. ':offers', 'rider:' .. rider .. ':orders'
        redis.call('ZREMRANGEBYSCORE', offers_key, '-inf', now)
        -- An open offer reserves a slot, so offers alone can never exceed capacity.
        local load = redis.call('SCARD', orders_key) + redis.call('ZCARD', offers_key)
        local capacity = tonumber(redis.call('HGET', 'user:' .. rider, 'capacity') or 1)
        if load < capacity then
          if redis.call('SISMEMBER', tried, rider) == 1 then
            skipped = true
          else
            local batched = false
            for _, other in ipairs(redis.call('SMEMBERS', orders_key)) do
              local b = redis.call('HMGET', 'order:' .. other, 'status', 'restaurant_id', 'drop_lat', 'drop_lng')
              if b[1] == 'READY' and b[2] == o[8]
                and metres(o[6], o[7], b[3], b[4]) <= tonumber(ARGV[8]) then batched = true end
            end
            local score = batched and dist - tonumber(ARGV[7]) or dist
            if not best or score < best_score then
              best, best_score, best_dist, best_batched = rider, score, dist, batched
            end
          end
        end
      end
    end

    if not best then
      -- Everyone free has already been asked: start a new round.
      if skipped then redis.call('DEL', tried) end
      redis.call('HINCRBY', key, 'dispatch_misses', 1)
      redis.call('HDEL', key, 'offer_id')
      redis.call('ZADD', 'dispatch:queue', now + tonumber(ARGV[9]), id)
      return {'NO_RIDER'}
    end

    local expires = now + tonumber(ARGV[4])
    redis.call('HSET', 'offer:' .. offer_id, 'order_id', id, 'rider_id', best, 'status', 'PENDING',
      'distance_m', math.floor(best_dist), 'batched', best_batched and '1' or '0', 'created_at', now, 'expires_at', expires)
    redis.call('EXPIRE', 'offer:' .. offer_id, 86400)
    redis.call('ZADD', 'rider:' .. best .. ':offers', expires, offer_id)
    redis.call('SADD', tried, best)
    redis.call('EXPIRE', tried, 86400)
    redis.call('HSET', key, 'offer_id', offer_id)
    redis.call('HINCRBY', key, 'offers_made', 1)
    redis.call('ZADD', 'dispatch:queue', expires, id)
    log_event(id, now, 'OFFERED', best)
    return {'OFFERED', best, tostring(expires)}
  `,

  // The only place a rider is ever written onto an order.
  // ARGV: offerId, riderId, now
  acceptOffer: `${helpers}
    local offer_key, rider, now = 'offer:' .. ARGV[1], ARGV[2], tonumber(ARGV[3])
    local f = redis.call('HMGET', offer_key, 'order_id', 'rider_id', 'status', 'expires_at', 'batched')
    if not f[1] then return {'NOT_FOUND'} end
    if f[2] ~= rider then return {'FORBIDDEN'} end
    if f[3] == 'ACCEPTED' then return {'REPLAY', f[1]} end
    if f[3] ~= 'PENDING' then return {f[3]} end
    if tonumber(f[4]) <= now then return {'EXPIRED'} end
    local key, orders_key = 'order:' .. f[1], 'rider:' .. rider .. ':orders'
    local o = redis.call('HMGET', key, 'status', 'rider_id')
    if o[1] ~= 'READY' or o[2] then return {'TAKEN'} end
    local capacity = tonumber(redis.call('HGET', 'user:' .. rider, 'capacity') or 1)
    if redis.call('SCARD', orders_key) >= capacity then return {'FULL'} end
    redis.call('HSET', offer_key, 'status', 'ACCEPTED')
    redis.call('HSET', key, 'rider_id', rider, 'assigned_at', now, 'batched', f[5])
    redis.call('SADD', orders_key, f[1])
    redis.call('ZREM', 'rider:' .. rider .. ':offers', ARGV[1])
    redis.call('ZREM', 'dispatch:queue', f[1])
    log_event(f[1], now, 'RIDER_ASSIGNED', rider)
    return {'OK', f[1]}
  `,

  // ARGV: offerId, riderId, now
  declineOffer: `${helpers}
    local offer_key = 'offer:' .. ARGV[1]
    local f = redis.call('HMGET', offer_key, 'order_id', 'rider_id', 'status')
    if not f[1] then return {'NOT_FOUND'} end
    if f[2] ~= ARGV[2] then return {'FORBIDDEN'} end
    if f[3] ~= 'PENDING' then return {f[3]} end
    redis.call('HSET', offer_key, 'status', 'DECLINED')
    redis.call('ZREM', 'rider:' .. ARGV[2] .. ':offers', ARGV[1])
    redis.call('HINCRBY', 'order:' .. f[1], 'offers_declined', 1)
    redis.call('ZADD', 'dispatch:queue', ARGV[3], f[1])
    log_event(f[1], ARGV[3], 'OFFER_DECLINED', ARGV[2])
    return {'OK', f[1]}
  `,

  // Fixed-window counter. ARGV: key, windowSeconds
  hit: `
    local n = redis.call('INCR', ARGV[1])
    if n == 1 then redis.call('EXPIRE', ARGV[1], ARGV[2]) end
    return {n, redis.call('TTL', ARGV[1])}
  `,
};
