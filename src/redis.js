import Redis from 'ioredis';
import { config } from './config.js';
import { scripts } from './scripts.js';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 5 });
// A connection in subscribe mode cannot run normal commands, so pub/sub gets its own.
export const subscriber = new Redis(config.redisUrl, { maxRetriesPerRequest: null });

for (const c of [redis, subscriber]) c.on('error', (e) => console.error('redis:', e.message));

// Each script becomes a method, e.g. redis.acceptOffer(...). Redis runs a script
// atomically, which is what makes the dispatch rules safe under concurrency.
for (const [name, lua] of Object.entries(scripts)) redis.defineCommand(name, { numberOfKeys: 0, lua });

export const keys = {
  user: (id) => `user:${id}`,
  email: (email) => `email:${email}`,
  order: (id) => `order:${id}`,
  events: (id) => `order:${id}:events`,
  offer: (id) => `offer:${id}`,
  riderOrders: (id) => `rider:${id}:orders`,
  riderOffers: (id) => `rider:${id}:offers`,
  riderLoc: (id) => `rider:${id}:loc`,
  userOrders: (id) => `user:${id}:orders`,
  channel: (id) => `track:${id}`,
  geo: 'riders:geo',
  seen: 'riders:seen',
  queue: 'dispatch:queue',
  recent: 'orders:recent',
};
