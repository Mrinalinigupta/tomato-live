import { randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from './config.js';
import { ApiError, latLng, rateLimit, validate } from './http.js';
import { keys, redis } from './redis.js';

const scrypt = promisify(scryptCb);

export const signToken = (user) =>
  jwt.sign({ role: user.role }, config.jwtSecret, { subject: user.id, expiresIn: '7d', algorithm: 'HS256' });

export function authenticate(req, _res, next) {
  const header = req.get('authorization') || '';
  // Browsers' EventSource cannot send headers, so the tracking stream may use ?token=.
  const token = header.startsWith('Bearer ') ? header.slice(7)
    : req.path.endsWith('/track') && typeof req.query.token === 'string' ? req.query.token : null;
  if (!token) throw new ApiError(401, 'UNAUTHENTICATED', 'Send Authorization: Bearer <token>');
  try {
    const claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: claims.sub, role: claims.role };
  } catch {
    throw new ApiError(401, 'INVALID_TOKEN', 'Token is invalid or expired');
  }
  next();
}

export const requireRole = (...roles) => (req, _res, next) => {
  if (!roles.includes(req.user.role)) throw new ApiError(403, 'FORBIDDEN', `Requires role: ${roles.join(' or ')}`);
  next();
};

export async function createUser({ id = randomUUID(), ...fields }) {
  await redis.hset(keys.user(id), { id, ...fields });
  return { id, ...fields };
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

async function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scrypt(password, salt, 32), Buffer.from(hash, 'hex'));
}

export async function register({ email, password, location, ...fields }) {
  const id = randomUUID();
  // SET NX claims the email atomically, so two signups cannot share it.
  if (!(await redis.set(keys.email(email), id, 'NX'))) throw new ApiError(409, 'EMAIL_TAKEN', 'Email is already registered');
  return createUser({ id, email, password: await hashPassword(password), ...fields, ...(location || {}) });
}

export async function seedAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  if (await redis.exists(keys.email(config.adminEmail))) return;
  await register({ email: config.adminEmail, password: config.adminPassword, role: 'admin', name: 'Admin' });
}

// Public logins for reviewers, listed in the README. Only created on test deployments.
export async function seedDemoUsers() {
  if (!config.evalEnabled) return;
  const near = { lat: 12.9716, lng: 77.5946 };
  const demo = [
    { role: 'customer', name: 'Demo customer', location: { lat: 12.9816, lng: 77.6046 } },
    { role: 'restaurant', name: 'Demo restaurant', location: near },
    { role: 'rider', name: 'Demo rider', capacity: 2 },
    { role: 'admin', name: 'Demo admin' },
  ];
  for (const user of demo) {
    const address = `${user.role}@demo.tomato.live`;
    if (!(await redis.exists(keys.email(address)))) await register({ email: address, password: 'tomato-demo-1', ...user });
  }
}

const email = z.string().trim().toLowerCase().pipe(z.email());
const registerSchema = z.object({
  email,
  password: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(100),
  role: z.enum(['customer', 'restaurant', 'rider']), // admins are never self-service
  location: latLng.optional(),
  capacity: z.number().int().min(1).max(5).optional(),
}).refine((b) => b.role !== 'restaurant' || b.location, { path: ['location'], message: 'Restaurants need a location' });

export const authRouter = Router();

authRouter.post('/register', rateLimit('register', 20, 60), async (req, res) => {
  const { capacity, ...body } = validate(registerSchema, req.body);
  const user = await register(body.role === 'rider' ? { ...body, capacity: capacity ?? 2 } : body);
  res.status(201).json({ id: user.id, role: user.role, token: signToken(user) });
});

authRouter.post('/login', rateLimit('login', 20, 60), async (req, res) => {
  const body = validate(z.object({ email, password: z.string().min(1).max(200) }), req.body);
  const id = await redis.get(keys.email(body.email));
  const user = id && (await redis.hgetall(keys.user(id)));
  if (!user?.password || !(await checkPassword(body.password, user.password))) {
    throw new ApiError(401, 'BAD_CREDENTIALS', 'Email or password is wrong');
  }
  res.json({ id: user.id, role: user.role, token: signToken(user) });
});
