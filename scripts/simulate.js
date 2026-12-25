// 100 riders, 200 orders. Usage: BASE_URL=... PAYMENT_WEBHOOK_SECRET=... npm run simulate
import { createHmac, randomUUID } from 'node:crypto';
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const N = +process.env.ORDERS || 200;
const near = { lat: 25.5941, lng: 85.1376 };
const call = async (path, token, body, headers = {}) => {
  const res = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path} ${res.status} ${json.error?.code}`);
  return json;
};
const a = await call('/api/eval/actors', null, { riders: 100, restaurants: 5, customers: 20, near, rider_capacity: 2 });
const jitter = (x) => x + (Math.random() - 0.5) * 0.01;
const pingAll = () => Promise.all(a.riders.map((r) => call(`/api/riders/${r.id}/location`, r.token, { lat: jitter(near.lat), lng: jitter(near.lng) })));
await pingAll();
const pinger = setInterval(() => pingAll().catch(() => {}), 5000);

for (let i = 0; i < N; i++) {
  const c = a.customers[i % a.customers.length], r = a.restaurants[i % a.restaurants.length];
  const o = await call('/api/orders', c.token, { restaurant_id: r.id, items: [{ name: 'Thali', price: 120, qty: 1 }] }, { 'idempotency-key': randomUUID() });
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  await call('/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
  await call(`/api/orders/${o.id}/status`, r.token, { status: 'ACCEPTED' });
  await call(`/api/orders/${o.id}/status`, r.token, { status: 'READY' });
}

const assigned = new Map(), delivered = new Set(), load = new Map();
let doubles = 0, maxLoad = 0;
const deadline = Date.now() + 180_000;
while (delivered.size < N && Date.now() < deadline) {
  await Promise.all(a.riders.map(async (r) => {
    const { offers } = await call(`/api/riders/${r.id}/offers`, r.token);
    for (const f of offers) {
      try { await call(`/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token, {}); } catch { continue; }
      if (assigned.has(f.order_id) && assigned.get(f.order_id) !== r.id) doubles++;
      assigned.set(f.order_id, r.id);
      load.set(r.id, (load.get(r.id) || 0) + 1);
      maxLoad = Math.max(maxLoad, load.get(r.id));
      setTimeout(async () => {
        await call(`/api/orders/${f.order_id}/status`, r.token, { status: 'PICKED_UP' });
        load.set(r.id, load.get(r.id) - 1); // counted before the server frees the slot
        await call(`/api/orders/${f.order_id}/status`, r.token, { status: 'DELIVERED' });
        delivered.add(f.order_id);
      }, 3000);
    }
  }));
  await new Promise((res) => setTimeout(res, 500));
}
clearInterval(pinger);
console.log({ orders: N, assigned: assigned.size, delivered: delivered.size, doubleAssignments: doubles, maxRiderLoad: maxLoad });
process.exit(delivered.size === N && !doubles && maxLoad <= 2 ? 0 : 1);
