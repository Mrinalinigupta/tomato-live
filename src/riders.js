import { Router } from 'express';
import { config } from './config.js';
import { ApiError, latLng, validate } from './http.js';
import { loadOrder, orderView, riderLocation } from './orders.js';
import { publishOrder } from './realtime.js';
import { keys, redis } from './redis.js';

export async function sweepOffline() {
  return redis.sweepOffline(Date.now() - config.riderTimeoutMs);
}

export const ridersRouter = Router();

// Riders act only as themselves; an admin may look but not act.
ridersRouter.use('/:id', (req, _res, next) => {
  const self = req.user.role === 'rider' && req.user.id === req.params.id;
  if (!self && !(req.user.role === 'admin' && req.method === 'GET')) {
    throw new ApiError(403, 'FORBIDDEN', 'You can only act as yourself');
  }
  next();
});

ridersRouter.post('/:id/location', async (req, res) => {
  const { lat, lng } = validate(latLng, req.body);
  const active = await redis.riderPing(req.params.id, lat, lng, Date.now());
  await Promise.all(active.map(async (id) => {
    const order = await loadOrder(id);
    if (order) await publishOrder(order, 'location');
  }));
  res.json({ ok: true, online: true, active_orders: active.length });
});

ridersRouter.get('/:id', async (req, res) => {
  const { id } = req.params;
  const user = await redis.hgetall(keys.user(id));
  if (user.role !== 'rider') throw new ApiError(404, 'RIDER_NOT_FOUND', 'Rider not found');
  const seen = Number(await redis.zscore(keys.seen, id));
  res.json({
    id,
    capacity: Number(user.capacity),
    online: Date.now() - seen < config.riderTimeoutMs,
    location: await riderLocation(id),
    active_orders: await redis.smembers(keys.riderOrders(id)),
  });
});

ridersRouter.get('/:id/offers', async (req, res) => {
  const ids = await redis.zrangebyscore(keys.riderOffers(req.params.id), `(${Date.now()}`, '+inf');
  const offers = await Promise.all(ids.map(async (id) => {
    const o = await redis.hgetall(keys.offer(id));
    return {
      offer_id: id,
      order_id: o.order_id,
      distance_m: Number(o.distance_m),
      batched: o.batched === '1',
      expires_at: new Date(Number(o.expires_at)).toISOString(),
    };
  }));
  res.json({ offers });
});

const OFFER_ERRORS = {
  NOT_FOUND: [404, 'OFFER_NOT_FOUND', 'Offer not found'],
  FORBIDDEN: [403, 'FORBIDDEN', 'This offer was made to another rider'],
  EXPIRED: [409, 'OFFER_EXPIRED', 'The 30 second window has passed, the order moved on'],
  REVOKED: [409, 'OFFER_REVOKED', 'The order was cancelled'],
  DECLINED: [409, 'OFFER_DECLINED', 'You already declined this offer'],
  ACCEPTED: [409, 'OFFER_ACCEPTED', 'You already accepted this offer'],
  TAKEN: [409, 'ORDER_UNAVAILABLE', 'The order is no longer available'],
  FULL: [409, 'RIDER_AT_CAPACITY', 'You are already carrying the maximum number of orders'],
};
const offerError = (code) => new ApiError(...(OFFER_ERRORS[code] || OFFER_ERRORS.TAKEN));

ridersRouter.post('/:id/offers/:offerId/accept', async (req, res) => {
  const [result, orderId] = await redis.acceptOffer(req.params.offerId, req.params.id, Date.now());
  if (result !== 'OK' && result !== 'REPLAY') throw offerError(result);
  const order = await loadOrder(orderId);
  if (result === 'OK') await publishOrder(order, 'rider_assigned');
  res.json({ accepted: true, offer_id: req.params.offerId, order_id: orderId, order: await orderView(order) });
});

ridersRouter.post('/:id/offers/:offerId/decline', async (req, res) => {
  const [result, orderId] = await redis.declineOffer(req.params.offerId, req.params.id, Date.now());
  if (result !== 'OK') throw offerError(result);
  res.json({ declined: true, order_id: orderId });
});
