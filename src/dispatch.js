import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { keys, redis } from './redis.js';
import { sweepOffline } from './riders.js';

// Surge = orders waiting for a rider / riders online.
export async function surge() {
  const [waiting, online] = await Promise.all([
    redis.zcard(keys.queue),
    redis.zcount(keys.seen, Date.now() - config.riderTimeoutMs, '+inf'),
  ]);
  const ratio = waiting / Math.max(1, online);
  return { waiting_orders: waiting, riders_online: online, ratio: Number(ratio.toFixed(2)), active: ratio >= config.surgeThreshold };
}

export async function dispatchOne(orderId, surgeActive = false) {
  const misses = Number(await redis.hget(keys.order(orderId), 'dispatch_misses')) || 0;
  // Search close first and widen 1 km per miss. In a surge use the full radius at once.
  const radius = surgeActive ? config.maxRadiusM : Math.min(config.maxRadiusM, config.radiusM + misses * 1000);
  return redis.dispatchOrder(orderId, randomUUID(), Date.now(), config.offerTtlMs, radius,
    config.riderTimeoutMs, config.batchBonusM, config.batchDropRadiusM, config.retryMs);
}

export async function workOnce() {
  const ids = await redis.claimJobs(Date.now(), config.leaseMs, 50);
  if (ids.length === 0) return 0;
  const { active } = await surge();
  // A failed job is only logged: its lease runs out and the queue hands it out again.
  await Promise.all(ids.map((id) => dispatchOne(id, active).catch((e) => console.error('dispatch', id, e.message))));
  return ids.length;
}

export function startWorker() {
  let running = true;
  const loop = (fn, delay) => (async () => {
    while (running) {
      try { await fn(); } catch (e) { console.error('worker:', e.message); }
      await new Promise((r) => setTimeout(r, delay));
    }
  })();
  const loops = [loop(workOnce, config.pollMs), loop(sweepOffline, 5_000)];
  return async () => { running = false; await Promise.race([loops[0], new Promise((r) => setTimeout(r, 2000))]); };
}
