// Needs a running server with ENABLE_EVAL=true.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
// A random area per run keeps riders from earlier runs out of the radius.
const near = { lat: 10 + Math.random() * 40, lng: 10 + Math.random() * 40 };

const call = async (path, token, body, headers = {}) => {
  const res = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const webhook = (o, { secret = SECRET, t = Math.floor(Date.now() / 1000), eventId = randomUUID() } = {}) => {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  return call('/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}` });
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('webhooks, state machine, idempotency, and dispatch races', async () => {
  const { body: a } = await call('/api/eval/actors', null, { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 });
  const [rider] = a.riders, [rest] = a.restaurants, [cust] = a.customers;
  const order = { restaurant_id: rest.id, items: [{ name: 'Thali', price: 120, qty: 2 }] };
  const place = (key) => call('/api/orders', cust.token, order, { 'idempotency-key': key });

  const same = await Promise.all(Array.from({ length: 5 }, () => place('same-key')));
  assert.equal(new Set(same.map((r) => r.body.id)).size, 1, 'one order per key');
  assert.equal(same.filter((r) => r.status === 201).length, 1);

  const orders = [same[0].body, (await place('k2')).body, (await place('k3')).body];
  const status = (o, who, s) => call(`/api/orders/${o.id}/status`, who.token, { status: s });
  assert.equal((await status(orders[0], rest, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await webhook(orders[0], { secret: 'wrong' })).status, 401);
  assert.equal((await webhook(orders[0], { t: 1000 })).status, 401);
  assert.equal((await webhook(orders[0], { eventId: 'evt-' + orders[0].id })).body.duplicate, false);
  assert.equal((await webhook(orders[0], { eventId: 'evt-' + orders[0].id })).body.duplicate, true);
  assert.equal((await status(orders[0], rest, 'READY')).body.error.code, 'ILLEGAL_TRANSITION');

  await call(`/api/riders/${rider.id}/location`, rider.token, near);
  for (const o of orders) {
    await webhook(o);
    await status(o, rest, 'ACCEPTED');
    await status(o, rest, 'READY');
  }
  await sleep(3000);
  const { body } = await call(`/api/riders/${rider.id}/offers`, rider.token);
  assert.equal(body.offers.length, 2, 'offers never exceed capacity');
  const results = await Promise.all([...body.offers, ...body.offers].map((f) =>
    call(`/api/riders/${rider.id}/offers/${f.offer_id}/accept`, rider.token, {})));
  assert.ok(results.every((r) => r.status === 200), 'retried accepts are idempotent');
  await sleep(4000);
  assert.equal((await call(`/api/riders/${rider.id}/offers`, rider.token)).body.offers.length, 0, 'full rider gets no third offer');
});
