import { createHash } from 'node:crypto';
import { q, tx, id, ApiError } from './core.js';
import { enqueue } from './dispatch.js';
import { syncOrder, riderPosition, eta } from './tracking.js';

const NEXT = { PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'], PICKED_UP: ['DELIVERED'], DELIVERED: [], CANCELLED: [] };

export const view = (o) => ({ id: o.id, status: o.status, total: Number(o.total), payment_status: o.payment_status,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id, items: o.items,
  dropoff: { lat: o.drop_lat, lng: o.drop_lng }, created_at: o.created_at });

const owns = (o, u) => u.role === 'admin' || o[`${u.role}_id`] === u.id;

export async function getOrder(orderId, user) {
  const [o] = await q(`SELECT * FROM orders WHERE id=$1`, [orderId]);
  if (!o || !owns(o, user)) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
  const out = { ...view(o), eta_seconds: null };
  if (o.rider_id && !['DELIVERED', 'CANCELLED'].includes(o.status)) {
    const [r] = await q(`SELECT lat, lng FROM users WHERE id=$1`, [o.restaurant_id]);
    const pos = await riderPosition(o.rider_id);
    out.rider_location = pos;
    if (pos) out.eta_seconds = eta(pos, { status: o.status, restaurant: r, drop: out.dropoff });
  }
  return out;
}

export async function create(user, key, body) {
  if (!key || key.length > 200) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
  const [r] = await q(`SELECT lat, lng FROM users WHERE id=$1 AND role='restaurant'`, [body.restaurant_id]);
  if (!r) throw new ApiError(400, 'INVALID_RESTAURANT', 'Unknown restaurant_id');
  const total = body.items.reduce((s, i) => s + i.price * i.qty, 0).toFixed(2);
  const drop = body.dropoff ?? { lat: r.lat + 0.01, lng: r.lng + 0.01 };
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const [made] = await q(`INSERT INTO orders(id,customer_id,restaurant_id,total,items,drop_lat,drop_lng,idem_key,req_hash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (customer_id, idem_key) DO NOTHING RETURNING *`,
    [id('ord'), user.id, body.restaurant_id, total, JSON.stringify(body.items), drop.lat, drop.lng, key, hash]);
  if (made) return { created: true, order: view(made) };
  const [old] = await q(`SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2`, [user.id, key]);
  if (old.req_hash !== hash) throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'Key was used with a different body');
  return { created: false, order: view(old) };
}

export async function transition(user, orderId, to) {
  await tx(async (c) => {
    const [o] = await q(`SELECT * FROM orders WHERE id=$1 FOR UPDATE`, [orderId], c);
    if (!o || !owns(o, user)) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (!NEXT[o.status].includes(to)) throw new ApiError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${to}`);
    const allowed = { restaurant: ['ACCEPTED', 'READY', 'CANCELLED'], rider: ['PICKED_UP', 'DELIVERED'],
      customer: o.status === 'PLACED' ? ['CANCELLED'] : [], admin: Object.keys(NEXT) }[user.role];
    if (!allowed.includes(to)) throw new ApiError(403, 'FORBIDDEN', `A ${user.role} cannot set ${to} now`);
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') throw new ApiError(409, 'PAYMENT_REQUIRED', 'Order is not paid');
    if (to === 'PICKED_UP' && !o.rider_id) throw new ApiError(409, 'NO_RIDER', 'No rider is assigned');
    await q(`UPDATE orders SET status=$2 WHERE id=$1`, [orderId, to], c);
    await q(`INSERT INTO order_events(order_id,type) VALUES($1,$2)`, [orderId, to], c);
    if (['DELIVERED', 'CANCELLED'].includes(to)) {
      if (o.rider_id) await q(`UPDATE users SET active_count=active_count-1 WHERE id=$1`, [o.rider_id], c);
      await q(`UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING'`, [orderId], c);
    }
  });
  await syncOrder(orderId);
  if (to === 'READY') await enqueue(orderId);
  return getOrder(orderId, user);
}
