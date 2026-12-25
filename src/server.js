import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import swagger from 'swagger-ui-express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { env, q, id, migrate, ApiError } from './core.js';
import * as orders from './orders.js';
import { accept, startDispatch } from './dispatch.js';
import { ping, stream } from './tracking.js';
import { verify, handle } from './payments.js';
import { ask, classify } from './support.js';
import spec from './docs.js';

const app = express();
app.set('trust proxy', 1);
app.use('/docs', swagger.serve, swagger.setup(spec));
app.get('/', (_, res) => res.redirect('/docs'));
app.get('/health', (_, res) => res.json({ ok: true }));

const parse = (schema, data) => {
  const r = schema.safeParse(data);
  if (!r.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid input', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
};
const lat = z.number().min(-85).max(85), lng = z.number().min(-180).max(180);
const point = z.object({ lat, lng });

// Registered before the JSON parser: the signature covers the raw bytes.
app.post('/api/payments/webhook', express.raw({ type: '*/*', limit: '100kb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  verify(req.get('x-signature'), raw);
  let json; try { json = JSON.parse(raw); } catch { throw new ApiError(400, 'INVALID_JSON', 'Body is not JSON'); }
  const event = parse(z.object({ id: z.string().min(1), type: z.literal('payment.succeeded'),
    data: z.object({ order_id: z.string(), amount: z.number() }) }), json);
  res.json(await handle(event));
});
app.use(express.json({ limit: '100kb' }));

const sign = (u) => jwt.sign({ id: u.id, role: u.role }, env.jwt, { expiresIn: '60d' });
const auth = (...roles) => (req, _res, next) => {
  const token = req.get('authorization')?.replace(/^Bearer /i, '') ?? (req.path.endsWith('/track') ? req.query.token : null);
  try { req.user = jwt.verify(token, env.jwt, { algorithms: ['HS256'] }); }
  catch { throw new ApiError(401, 'UNAUTHORIZED', 'Missing or invalid token'); }
  if (roles.length && !roles.includes(req.user.role)) throw new ApiError(403, 'FORBIDDEN', 'Role not allowed');
  next();
};
const self = (req) => { if (req.user.role !== 'admin' && req.user.id !== req.params.id) throw new ApiError(403, 'FORBIDDEN', 'Not your account'); };
const limit = (max) => rateLimit({ windowMs: 60_000, limit: max, standardHeaders: true, legacyHeaders: false,
  handler: (_r, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }) });

const creds = z.object({ email: z.string().email(), password: z.string().min(8).max(72) });
app.post('/api/auth/register', limit(30), async (req, res) => {
  const b = parse(creds.extend({ role: z.enum(['customer', 'restaurant', 'rider']), lat: lat.optional(), lng: lng.optional() })
    .refine((v) => v.role !== 'restaurant' || (v.lat != null && v.lng != null), 'Restaurants need lat and lng'), req.body);
  const u = { id: id(b.role), role: b.role };
  try {
    await q(`INSERT INTO users(id,role,email,password_hash,lat,lng) VALUES($1,$2,$3,$4,$5,$6)`,
      [u.id, u.role, b.email, await bcrypt.hash(b.password, 10), b.lat, b.lng]);
  } catch (e) { if (e.code === '23505') throw new ApiError(409, 'EMAIL_TAKEN', 'Email already registered'); throw e; }
  res.status(201).json({ ...u, token: sign(u) });
});
app.post('/api/auth/login', limit(30), async (req, res) => {
  const b = parse(creds, req.body);
  const [u] = await q(`SELECT * FROM users WHERE email=$1`, [b.email]);
  if (!u || !(await bcrypt.compare(b.password, u.password_hash))) throw new ApiError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  res.json({ id: u.id, role: u.role, token: sign(u) });
});

app.post('/api/eval/actors', async (req, res) => {
  if (process.env.ENABLE_EVAL !== 'true') throw new ApiError(404, 'NOT_FOUND', 'Route not found');
  const count = z.number().int().min(0).max(500).default(0);
  const b = parse(z.object({ riders: count, restaurants: count, customers: count, near: point, rider_capacity: z.number().int().min(1).max(10).default(2) }), req.body);
  const make = async (role, n) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      const u = { id: id(role), role };
      const jitter = () => (Math.random() - 0.5) * 0.01;
      await q(`INSERT INTO users(id,role,lat,lng,capacity) VALUES($1,$2,$3,$4,$5)`,
        [u.id, role, b.near.lat + jitter(), b.near.lng + jitter(), b.rider_capacity]);
      out.push({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity: b.rider_capacity }) });
    }
    return out;
  };
  res.json({ riders: await make('rider', b.riders), restaurants: await make('restaurant', b.restaurants), customers: await make('customer', b.customers) });
});

app.post('/api/orders', auth('customer'), async (req, res) => {
  const b = parse(z.object({ restaurant_id: z.string(), dropoff: point.optional(),
    items: z.array(z.object({ name: z.string().min(1), price: z.number().positive().max(100000), qty: z.number().int().positive().max(100) })).min(1).max(50) }), req.body);
  const { created, order } = await orders.create(req.user, req.get('idempotency-key'), b);
  res.status(created ? 201 : 200).json(order);
});
app.get('/api/orders/:id', auth(), async (req, res) => res.json(await orders.getOrder(req.params.id, req.user)));
app.post('/api/orders/:id/status', auth(), async (req, res) => {
  const b = parse(z.object({ status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) }), req.body);
  res.json(await orders.transition(req.user, req.params.id, b.status));
});
app.get('/api/orders/:id/track', auth(), async (req, res) => stream(req, res, req.params.id, await orders.getOrder(req.params.id, req.user)));

app.post('/api/riders/:id/location', auth('rider'), async (req, res) => {
  self(req);
  await ping(req.params.id, parse(point, req.body));
  res.json({ ok: true });
});
app.get('/api/riders/:id/offers', auth('rider', 'admin'), async (req, res) => {
  self(req);
  res.json({ offers: await q(`SELECT id AS offer_id, order_id FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>now()`, [req.params.id]) });
});
app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  self(req);
  res.json({ accepted: true, order_id: await accept(req.params.id, req.params.offerId) });
});

app.post('/api/support/ask', auth('customer'), limit(20), async (req, res) =>
  res.json(await ask(req.user, parse(z.object({ question: z.string().min(1).max(500), order_id: z.string().optional() }), req.body))));
app.get('/api/support/delays', auth('admin'), async (_req, res) => {
  const open = await q(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at DESC LIMIT 200`);
  const delays = [];
  for (const o of open) delays.push({ order_id: o.id, status: o.status, reason: await classify(o) });
  res.json({ delays });
});

app.use(() => { throw new ApiError(404, 'NOT_FOUND', 'Route not found'); });
app.use((e, _req, res, _next) => {
  const known = e instanceof ApiError || e.status < 500;
  if (!known) console.error(e);
  res.status(known ? e.status : 500).json({ error: known
    ? { code: e.code ?? 'BAD_REQUEST', message: e.message, details: e.details }
    : { code: 'INTERNAL', message: 'Something went wrong' } });
});

await migrate();
if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  await q(`INSERT INTO users(id,role,email,password_hash) VALUES($1,'admin',$2,$3) ON CONFLICT (email) DO NOTHING`,
    [id('admin'), process.env.ADMIN_EMAIL, await bcrypt.hash(process.env.ADMIN_PASSWORD, 10)]);
}
startDispatch();
app.listen(env.port, () => console.log(`listening on ${env.port}`));
