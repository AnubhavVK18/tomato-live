import pg from 'pg';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

const need = (k) => { if (!process.env[k]) throw new Error(`${k} is required`); return process.env[k]; };
export const env = {
  port: +process.env.PORT || 3000,
  db: process.env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redis: process.env.REDIS_URL || 'redis://localhost:6379',
  jwt: need('JWT_SECRET'),
  webhook: need('PAYMENT_WEBHOOK_SECRET'),
  radius: +process.env.DISPATCH_RADIUS_M || 5000,
  offerSecs: +process.env.OFFER_TTL_SECONDS || 30,
};

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); Object.assign(this, { status, code, details }); }
}
export const id = (p) => `${p}_${randomUUID()}`;
export const pool = new pg.Pool({ connectionString: env.db, max: +process.env.DB_POOL || 15 });
export const q = async (sql, args, c = pool) => (await c.query(sql, args)).rows;
export const newRedis = () => new Redis(env.redis, { maxRetriesPerRequest: null });
export const redis = newRedis();

export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

export const migrate = () => pool.query(`
CREATE TABLE IF NOT EXISTS users(
  id text PRIMARY KEY, role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE, password_hash text, lat float8, lng float8,
  capacity int NOT NULL DEFAULT 2, active_count int NOT NULL DEFAULT 0,
  CHECK (active_count >= 0 AND active_count <= capacity));
CREATE TABLE IF NOT EXISTS orders(
  id text PRIMARY KEY, customer_id text NOT NULL REFERENCES users, restaurant_id text NOT NULL REFERENCES users,
  rider_id text REFERENCES users, status text NOT NULL DEFAULT 'PLACED',
  payment_status text NOT NULL DEFAULT 'PENDING', total numeric(10,2) NOT NULL, items jsonb NOT NULL,
  drop_lat float8 NOT NULL, drop_lng float8 NOT NULL, idem_key text NOT NULL, req_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(customer_id, idem_key));
CREATE TABLE IF NOT EXISTS offers(
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders, rider_id text NOT NULL REFERENCES users,
  status text NOT NULL DEFAULT 'PENDING', expires_at timestamptz NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers(order_id) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id) WHERE status='PENDING';
CREATE TABLE IF NOT EXISTS order_events(order_id text NOT NULL, type text NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS events_order ON order_events(order_id);
CREATE TABLE IF NOT EXISTS payment_events(id text PRIMARY KEY, order_id text NOT NULL, at timestamptz NOT NULL DEFAULT now());
`);
