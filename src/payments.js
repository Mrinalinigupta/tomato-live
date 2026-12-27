import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from './config.js';
import { ApiError, validate } from './http.js';
import { loadOrder } from './orders.js';
import { publishOrder } from './realtime.js';
import { redis } from './redis.js';

export const sign = (secret, t, rawBody) => createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');

export function verifySignature(header, rawBody, nowSec = Date.now() / 1000) {
  const match = /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header || '');
  if (!match) throw new ApiError(401, 'INVALID_SIGNATURE', 'X-Signature is missing or malformed');
  const [, t, given] = match;
  const expected = Buffer.from(sign(config.webhookSecret, t, rawBody), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(given, 'hex'))) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'Signature does not match');
  }
  // The timestamp is part of the signed text, so an attacker cannot refresh an old request.
  if (Math.abs(nowSec - Number(t)) > config.webhookToleranceSec) {
    throw new ApiError(401, 'STALE_SIGNATURE', 'Timestamp is outside the allowed window');
  }
}

const eventSchema = z.object({ id: z.string().min(1).max(200), type: z.string().min(1), data: z.unknown() });
const paymentSchema = z.object({ order_id: z.string().min(1).max(100), amount: z.number() });

// Mounted with express.raw: the signature covers the exact bytes that were sent.
export async function paymentWebhook(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  verifySignature(req.get('x-signature'), raw);
  let json;
  try { json = JSON.parse(raw.toString('utf8')); } catch { throw new ApiError(400, 'INVALID_JSON', 'Request body is not valid JSON'); }
  const event = validate(eventSchema, json);
  if (event.type !== 'payment.succeeded') return res.json({ received: true, ignored: true });

  const { order_id: orderId, amount } = validate(paymentSchema, event.data);
  const order = await loadOrder(orderId);
  if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
  if (Math.round(amount * 100) !== Math.round(order.total * 100)) {
    throw new ApiError(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
  }
  const result = await redis.applyPayment(event.id, orderId, Date.now(), config.orderTtlSec);
  if (result === 'NOT_FOUND') throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
  if (result === 'PAID') await publishOrder(await loadOrder(orderId), 'status');
  // Repeats get a 200 so the provider stops retrying, but they change nothing.
  res.json({ received: true, duplicate: result === 'DUPLICATE' || result === 'ALREADY_PAID', result });
}
