import express from 'express';
import { authenticate, authRouter } from './auth.js';
import { config } from './config.js';
import { createActors } from './eval.js';
import { ApiError, errorHandler, rateLimit } from './http.js';
import { docsPage, openapi } from './openapi.js';
import { ordersRouter } from './orders.js';
import { paymentWebhook } from './payments.js';
import { trackOrder } from './realtime.js';
import { redis } from './redis.js';
import { ridersRouter } from './riders.js';
import { opsRouter, supportRouter } from './support.js';

export const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Before the JSON parser: the webhook signature needs the raw bytes.
app.post('/api/payments/webhook', express.raw({ type: () => true, limit: '100kb' }), paymentWebhook);
app.use(express.json({ limit: '100kb' }));

app.get('/', (_req, res) => res.redirect('/docs'));
app.get('/docs', (_req, res) => res.type('html').send(docsPage));
app.get('/openapi.json', (_req, res) => res.json(openapi));
app.get('/health', async (_req, res) => {
  await redis.ping();
  res.json({ status: 'ok' });
});

if (config.evalEnabled) app.post('/api/eval/actors', createActors);
app.use('/api/auth', authRouter);

app.use('/api', authenticate, rateLimit('api', 1000, 10));
app.get('/api/orders/:id/track', trackOrder);
app.use('/api/orders', ordersRouter);
app.use('/api/riders', ridersRouter);
app.use('/api/support', supportRouter);
app.use('/api/ops', opsRouter);

app.use((_req, _res) => { throw new ApiError(404, 'NOT_FOUND', 'No such endpoint'); });
app.use(errorHandler);
