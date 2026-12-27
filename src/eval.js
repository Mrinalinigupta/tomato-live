import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { signToken } from './auth.js';
import { latLng, validate } from './http.js';
import { keys, redis } from './redis.js';

const count = z.number().int().min(0).max(1000).default(0);
const schema = z.object({
  riders: count, restaurants: count, customers: count,
  near: latLng.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

// A random point within `metres` of the centre.
function scatter({ lat, lng }, metres) {
  const r = metres * Math.sqrt(Math.random());
  const a = 2 * Math.PI * Math.random();
  return { lat: lat + (r * Math.cos(a)) / 111_320, lng: lng + (r * Math.sin(a)) / (111_320 * Math.cos((lat * Math.PI) / 180)) };
}

export async function createActors(req, res) {
  const body = validate(schema, req.body);
  const pipeline = redis.pipeline();
  const make = (role, n, spread, extra = {}) => Array.from({ length: n }, (_, i) => {
    const user = { id: randomUUID(), role, name: `Eval ${role} ${i + 1}`, ...scatter(body.near, spread), ...extra };
    pipeline.hset(keys.user(user.id), user);
    pipeline.expire(keys.user(user.id), 7 * 24 * 3600);
    return { id: user.id, token: signToken(user), ...extra };
  });
  // Riders are offline until their first ping, like real ones.
  const out = {
    riders: make('rider', body.riders, 0, { capacity: body.rider_capacity }),
    restaurants: make('restaurant', body.restaurants, 500),
    customers: make('customer', body.customers, 2000),
  };
  await pipeline.exec();
  res.status(201).json(out);
}
