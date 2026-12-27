const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(v) ? v : fallback;
};

const production = process.env.NODE_ENV === 'production';
if (production && !process.env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
if (production && !process.env.WEBHOOK_SECRET) throw new Error('WEBHOOK_SECRET is required in production');

export const config = {
  port: num('PORT', 3000),
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  jwtSecret: process.env.JWT_SECRET || 'dev-only-secret',
  webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  webhookToleranceSec: num('WEBHOOK_TOLERANCE_SEC', 300),
  evalEnabled: process.env.EVAL_HOOKS_ENABLED === 'true',
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,

  offerTtlMs: num('OFFER_TTL_MS', 30_000),
  riderTimeoutMs: num('RIDER_TIMEOUT_MS', 60_000),
  radiusM: num('DISPATCH_RADIUS_M', 5_000),
  maxRadiusM: num('DISPATCH_MAX_RADIUS_M', 8_000),
  retryMs: num('DISPATCH_RETRY_MS', 1_000),
  leaseMs: num('DISPATCH_LEASE_MS', 10_000),
  pollMs: num('DISPATCH_POLL_MS', 100),
  batchBonusM: num('BATCH_BONUS_M', 500),
  batchDropRadiusM: num('BATCH_DROP_RADIUS_M', 1_500),
  surgeThreshold: num('SURGE_THRESHOLD', 1.5),

  riderSpeedKmh: num('RIDER_SPEED_KMH', 22),
  roadFactor: 1.3, // straight-line distance -> approximate road distance
  prepMinutes: num('PREP_MINUTES', 15),
  handoverSec: 120, // parking + collecting the food

  orderTtlSec: num('ORDER_TTL_SEC', 7 * 24 * 3600),
  rateLimitEnabled: process.env.RATE_LIMIT_ENABLED !== 'false',

  // Any OpenAI-compatible chat API with tool calling (Groq, Gemini, OpenAI...). Optional.
  llmKey: process.env.LLM_API_KEY,
  llmBaseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
  llmModel: process.env.LLM_MODEL || 'llama-3.3-70b-versatile',
};
