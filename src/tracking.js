import { redis, newRedis, env, q } from './core.js';

const GEO = 'riders:geo', SEEN = 'riders:seen';
export const OFFLINE_MS = 60_000;

export const meters = (a, b) => {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
};
// Road factor 1.3, 5 m/s average, 2 min handover at the restaurant.
export function eta(rider, t) {
  const travel = (a, b) => meters(a, b) * 1.3 / 5;
  return Math.round(t.status === 'PICKED_UP' ? travel(rider, t.drop)
    : travel(rider, t.restaurant) + 120 + travel(t.restaurant, t.drop));
}

export const publish = (orderId, event, data) => redis.publish(`order:${orderId}`, JSON.stringify({ event, data }));

export async function riderPosition(riderId) {
  const [pos] = await redis.geopos(GEO, riderId);
  return pos && { lng: +pos[0], lat: +pos[1] };
}

export async function ping(riderId, { lat, lng }) {
  await redis.multi().geoadd(GEO, lng, lat, riderId).zadd(SEEN, Date.now(), riderId).exec();
  for (const [orderId, json] of Object.entries(await redis.hgetall(`rider:${riderId}:orders`))) {
    await publish(orderId, 'location', { lat, lng, eta_seconds: eta({ lat, lng }, JSON.parse(json)) });
  }
}

export async function nearest(point) {
  const ids = await redis.geosearch(GEO, 'FROMLONLAT', point.lng, point.lat, 'BYRADIUS', env.radius, 'm', 'ASC', 'COUNT', 200);
  if (!ids.length) return [];
  const seen = await redis.zmscore(SEEN, ...ids);
  return ids.filter((_, i) => Date.now() - seen[i] < OFFLINE_MS);
}

export async function dropOffline() {
  const stale = await redis.zrangebyscore(SEEN, '-inf', Date.now() - OFFLINE_MS);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}

// Keeps the per-rider active-order cache (read on every ping) in step with Postgres.
export async function syncOrder(orderId) {
  const [o] = await q(`SELECT o.*, r.lat r_lat, r.lng r_lng FROM orders o JOIN users r ON r.id=o.restaurant_id WHERE o.id=$1`, [orderId]);
  if (o.rider_id) {
    const key = `rider:${o.rider_id}:orders`;
    if (['DELIVERED', 'CANCELLED'].includes(o.status)) await redis.hdel(key, orderId);
    else await redis.hset(key, orderId, JSON.stringify({
      status: o.status, restaurant: { lat: o.r_lat, lng: o.r_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng } }));
  }
  await publish(orderId, 'status', { status: o.status, rider_id: o.rider_id, payment_status: o.payment_status });
}

const sub = newRedis();
const clients = new Map();
sub.psubscribe('order:*');
sub.on('pmessage', (_, channel, raw) => {
  const { event, data } = JSON.parse(raw);
  for (const res of clients.get(channel.slice(6)) ?? []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
});

export function stream(req, res, orderId, snapshot) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
  if (!clients.has(orderId)) clients.set(orderId, new Set());
  clients.get(orderId).add(res);
  const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
  req.on('close', () => { clearInterval(beat); clients.get(orderId)?.delete(res); if (!clients.get(orderId)?.size) clients.delete(orderId); });
}
