import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from './auth.js';
import { config } from './config.js';
import { etaSeconds, travelSec } from './eta.js';
import { ApiError, latLng, validate } from './http.js';
import { publishOrder } from './realtime.js';
import { keys, redis } from './redis.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

// The state machine: from -> to -> roles allowed to make that move.
export const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};

const NUMERIC = ['total', 'created_at', 'paid_at', 'accepted_at', 'ready_at', 'assigned_at', 'picked_up_at',
  'delivered_at', 'cancelled_at', 'promised_at', 'offers_made', 'offers_expired', 'offers_declined', 'dispatch_misses'];

export async function loadOrder(id) {
  const h = await redis.hgetall(keys.order(id));
  if (!h.id) return null;
  for (const f of NUMERIC) if (h[f] !== undefined) h[f] = Number(h[f]);
  h.items = JSON.parse(h.items);
  h.pickup = { lat: Number(h.pickup_lat), lng: Number(h.pickup_lng) };
  h.drop = { lat: Number(h.drop_lat), lng: Number(h.drop_lng) };
  return h;
}

export async function riderLocation(riderId) {
  if (!riderId) return null;
  const l = await redis.hgetall(keys.riderLoc(riderId));
  return l.at ? { lat: Number(l.lat), lng: Number(l.lng), updated_at: new Date(Number(l.at)).toISOString() } : null;
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

export async function orderView(o) {
  const loc = await riderLocation(o.rider_id);
  const eta = etaSeconds(o, loc);
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id || null,
    rider: o.rider_id ? { id: o.rider_id, location: loc } : null,
    items: o.items,
    pickup: o.pickup,
    drop: o.drop,
    eta_seconds: eta,
    eta_at: eta === null ? null : iso(Date.now() + eta * 1000),
    promised_at: iso(o.promised_at),
    batched: o.batched === '1',
    cancel_reason: o.cancel_reason || null,
    created_at: iso(o.created_at),
    accepted_at: iso(o.accepted_at),
    ready_at: iso(o.ready_at),
    assigned_at: iso(o.assigned_at),
    picked_up_at: iso(o.picked_up_at),
    delivered_at: iso(o.delivered_at),
  };
}

export async function getOrderFor(user, id) {
  const order = await loadOrder(id);
  if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
  const allowed = user.role === 'admin'
    || [order.customer_id, order.restaurant_id, order.rider_id].includes(user.id);
  if (!allowed) throw new ApiError(403, 'FORBIDDEN', 'This order belongs to someone else');
  return order;
}

const itemSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  menu_item_id: z.string().trim().min(1).max(100).optional(),
  qty: z.number().int().min(1).max(50).optional(),
  quantity: z.number().int().min(1).max(50).optional(),
  price: z.number().min(0).max(100_000).optional(),
}).refine((i) => i.name || i.menu_item_id, { message: 'Item needs a name or menu_item_id', path: ['name'] });

const createSchema = z.object({
  restaurant_id: z.string().min(1).max(100),
  items: z.array(itemSchema).min(1).max(50),
  drop: latLng.optional(),
  delivery_location: latLng.optional(), // accepted as another name for drop
});

const DEFAULT_PRICE = 199; // used when a line has no price; there is no menu service yet

export async function createOrder(user, body, idempotencyKey) {
  const restaurant = await redis.hgetall(keys.user(body.restaurant_id));
  if (restaurant.role !== 'restaurant') throw new ApiError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  let drop = body.drop || body.delivery_location;
  if (!drop) {
    const [lat, lng] = await redis.hmget(keys.user(user.id), 'lat', 'lng');
    if (!lat) throw new ApiError(400, 'VALIDATION_ERROR', 'Request validation failed', [{ field: 'drop', message: 'Required: no saved address' }]);
    drop = { lat: Number(lat), lng: Number(lng) };
  }

  const items = body.items.map((i) => ({
    name: i.name || i.menu_item_id, qty: i.qty ?? i.quantity ?? 1, price: i.price ?? DEFAULT_PRICE,
  }));
  // Sum in paise so 0.1 + 0.2 style float errors never reach the total.
  const total = items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.qty, 0) / 100;
  const pickup = { lat: Number(restaurant.lat), lng: Number(restaurant.lng) };
  const now = Date.now();
  const promised = now + (config.prepMinutes * 60 + 300 + config.handoverSec + travelSec(pickup, drop)) * 1000;
  const id = randomUUID();
  const fields = {
    id, status: 'PLACED', payment_status: 'PENDING', total,
    customer_id: user.id, restaurant_id: restaurant.id, items: JSON.stringify(items),
    pickup_lat: pickup.lat, pickup_lng: pickup.lng, drop_lat: drop.lat, drop_lng: drop.lng,
    created_at: now, promised_at: Math.round(promised),
  };
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const [result, orderId] = await redis.createOrder(
    `idem:${user.id}:${idempotencyKey}`, hash, id, user.id, now, config.orderTtlSec, ...Object.entries(fields).flat());
  if (result === 'CONFLICT') {
    throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different body');
  }
  return { replayed: result === 'REPLAY', order: await loadOrder(orderId) };
}

export async function changeStatus(user, id, to, reason = '') {
  const order = await getOrderFor(user, id);
  const now = Date.now();

  // Payment already moves a paid order to ACCEPTED. The restaurant's own ACCEPTED is then
  // its acknowledgement: it succeeds once and changes nothing else.
  if (order.status === 'ACCEPTED' && to === 'ACCEPTED' && user.role === 'restaurant'
    && (await redis.hsetnx(keys.order(id), 'restaurant_ack_at', now))) return order;

  const roles = TRANSITIONS[order.status][to];
  if (!roles) {
    throw new ApiError(409, 'ILLEGAL_TRANSITION', `Cannot move from ${order.status} to ${to}`,
      { from: order.status, to, allowed: Object.keys(TRANSITIONS[order.status]) });
  }
  if (!roles.includes(user.role)) throw new ApiError(403, 'FORBIDDEN', `Only ${roles.join(' or ')} can set ${to}`);

  const result = await redis.transition(id, order.status, to, user.id, now, user.role === 'rider' ? '1' : '0', reason);
  if (result === 'UNPAID') throw new ApiError(409, 'PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds');
  if (result === 'NOT_ASSIGNED') throw new ApiError(403, 'FORBIDDEN', 'You are not assigned to this order');
  if (result === 'STALE') throw new ApiError(409, 'ILLEGAL_TRANSITION', 'Order status changed at the same time, reload it');
  const updated = await loadOrder(id);
  await publishOrder(updated, 'status');
  return updated;
}

export const ordersRouter = Router();

ordersRouter.post('/', requireRole('customer'), async (req, res) => {
  const key = req.get('idempotency-key')?.trim();
  if (!key || key.length > 200) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (1-200 characters)');
  const { order, replayed } = await createOrder(req.user, validate(createSchema, req.body), key);
  if (replayed) res.set('Idempotent-Replayed', 'true');
  res.status(replayed ? 200 : 201).json(await orderView(order));
});

ordersRouter.get('/', async (req, res) => {
  const ids = req.user.role === 'rider' ? await redis.smembers(keys.riderOrders(req.user.id))
    : req.user.role === 'admin' ? await redis.zrevrange(keys.recent, 0, 49)
      : await redis.lrange(keys.userOrders(req.user.id), 0, 49);
  const orders = (await Promise.all(ids.map(loadOrder))).filter(Boolean);
  res.json({ orders: await Promise.all(orders.map(orderView)) });
});

ordersRouter.get('/:id', async (req, res) => {
  res.json(await orderView(await getOrderFor(req.user, req.params.id)));
});

ordersRouter.post('/:id/status', async (req, res) => {
  const body = validate(z.object({ status: z.enum(STATUSES), reason: z.string().max(300).optional() }), req.body);
  res.json(await orderView(await changeStatus(req.user, req.params.id, body.status, body.reason)));
});
