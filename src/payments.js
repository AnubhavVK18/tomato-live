import { createHmac, timingSafeEqual } from 'node:crypto';
import { env, q, tx, ApiError } from './core.js';
import { syncOrder } from './tracking.js';

export function verify(header = '', raw) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=')));
  const fail = () => { throw new ApiError(401, 'INVALID_SIGNATURE', 'Webhook signature is invalid or expired'); };
  if (!/^\d+$/.test(parts.t ?? '') || !/^[0-9a-f]{64}$/i.test(parts.v1 ?? '')) fail();
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) fail();
  const want = createHmac('sha256', env.webhook).update(`${parts.t}.`).update(raw).digest();
  if (!timingSafeEqual(want, Buffer.from(parts.v1, 'hex'))) fail();
}

export async function handle(event) {
  const { order_id: orderId, amount } = event.data;
  const result = await tx(async (c) => {
    const [o] = await q(`SELECT total, status, payment_status FROM orders WHERE id=$1 FOR UPDATE`, [orderId], c);
    if (!o) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (Math.abs(Number(o.total) - amount) > 0.001) throw new ApiError(400, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    const fresh = await q(`INSERT INTO payment_events(id,order_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id`, [event.id, orderId], c);
    if (!fresh.length || o.payment_status !== 'PENDING') return { duplicate: true };
    const status = o.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID';
    await q(`UPDATE orders SET payment_status=$2 WHERE id=$1`, [orderId, status], c);
    await q(`INSERT INTO order_events(order_id,type) VALUES($1,$2)`, [orderId, status], c);
    return { duplicate: false };
  });
  if (!result.duplicate) await syncOrder(orderId);
  return { received: true, ...result };
}
