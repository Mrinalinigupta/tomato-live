import { z } from 'zod';
import { config } from './config.js';
import { redis } from './redis.js';

// Every error leaves the API as {"error": {"code", "message", "details?"}}.
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export function validate(schema, value) {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  throw new ApiError(400, 'VALIDATION_ERROR', 'Request validation failed',
    result.error.issues.map((i) => ({ field: i.path.join('.') || 'body', message: i.message })));
}

export const latLng = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });

export function errorHandler(err, req, res, _next) {
  if (res.headersSent) return res.end();
  let e = err;
  if (err.type === 'entity.parse.failed') e = new ApiError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  else if (err.type === 'entity.too.large') e = new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  else if (err instanceof URIError) e = new ApiError(400, 'BAD_REQUEST', 'Malformed URL');
  else if (!(err instanceof ApiError) && err.status >= 400 && err.status < 500) e = new ApiError(err.status, 'BAD_REQUEST', 'Request could not be read');
  else if (!(err instanceof ApiError)) {
    console.error(err);
    e = new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
  res.status(e.status).json({ error: { code: e.code, message: e.message, ...(e.details && { details: e.details }) } });
}

// Counters live in Redis so the limit holds across several API instances.
export const rateLimit = (name, max, windowSec) => async (req, res, next) => {
  if (!config.rateLimitEnabled) return next();
  const [count, ttl] = await redis.hit(`rl:${name}:${req.user?.id || req.ip}`, windowSec);
  res.set({ 'RateLimit-Limit': max, 'RateLimit-Remaining': Math.max(0, max - count), 'RateLimit-Reset': ttl });
  if (count > max) {
    res.set('Retry-After', String(ttl));
    throw new ApiError(429, 'RATE_LIMITED', `Too many requests, retry in ${ttl}s`);
  }
  next();
};
