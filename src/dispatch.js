import { Queue, Worker } from 'bullmq';
import { env, q, tx, id, newRedis, ApiError } from './core.js';
import { nearest, dropOffline, syncOrder } from './tracking.js';

const connection = newRedis();
const queue = new Queue('dispatch', { connection, defaultJobOptions: { removeOnComplete: true, removeOnFail: 100 } });
export const enqueue = (orderId) => queue.add('dispatch', { orderId });

// Lock order everywhere: order row, then rider row. This avoids deadlocks.
async function offerNext(orderId) {
  const [o] = await q(`SELECT u.lat, u.lng FROM orders o JOIN users u ON u.id=o.restaurant_id WHERE o.id=$1`, [orderId]);
  if (!o) return;
  const candidates = await nearest(o);
  await tx(async (c) => {
    const [order] = await q(`SELECT * FROM orders WHERE id=$1 FOR UPDATE`, [orderId], c);
    if (order.status !== 'READY' || order.rider_id) return;
    if ((await q(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId], c)).length) return;
    // Riders who let this order's offer lapse in the last 2 minutes are skipped.
    const tried = new Set((await q(`SELECT rider_id FROM offers WHERE order_id=$1 AND expires_at > now() - interval '2 minutes'`, [orderId], c)).map((r) => r.rider_id));
    for (const riderId of candidates) {
      if (tried.has(riderId)) continue;
      const [rider] = await q(`SELECT capacity, active_count FROM users WHERE id=$1 AND role='rider' FOR NO KEY UPDATE SKIP LOCKED`, [riderId], c);
      if (!rider) continue;
      // A pending offer reserves a slot, so offers never exceed free capacity.
      const [{ n }] = await q(`SELECT count(*)::int n FROM offers WHERE rider_id=$1 AND status='PENDING'`, [riderId], c);
      if (rider.active_count + n >= rider.capacity) continue;
      await q(`INSERT INTO offers(id, order_id, rider_id, expires_at) VALUES($1,$2,$3, now() + make_interval(secs => $4))`,
        [id('off'), orderId, riderId, env.offerSecs], c);
      return;
    }
  });
}

export async function accept(riderId, offerId) {
  const [found] = await q(`SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2`, [offerId, riderId]);
  if (!found) throw new ApiError(404, 'OFFER_NOT_FOUND', 'Offer not found');
  const orderId = found.order_id;
  await tx(async (c) => {
    const [order] = await q(`SELECT * FROM orders WHERE id=$1 FOR UPDATE`, [orderId], c);
    await q(`SELECT 1 FROM users WHERE id=$1 FOR NO KEY UPDATE`, [riderId], c);
    const [offer] = await q(`SELECT status, expires_at > clock_timestamp() AS live FROM offers WHERE id=$1 FOR UPDATE`, [offerId], c);
    if (offer.status === 'ACCEPTED') return; // retry of a successful accept
    if (offer.status !== 'PENDING' || !offer.live) throw new ApiError(409, 'OFFER_EXPIRED', 'Offer is no longer valid');
    if (order.status !== 'READY' || order.rider_id) throw new ApiError(409, 'ORDER_UNAVAILABLE', 'Order is not available');
    const slot = await q(`UPDATE users SET active_count=active_count+1 WHERE id=$1 AND active_count<capacity RETURNING id`, [riderId], c);
    if (!slot.length) throw new ApiError(409, 'RIDER_AT_CAPACITY', 'Rider is at capacity');
    await q(`UPDATE orders SET rider_id=$2 WHERE id=$1`, [orderId, riderId], c);
    await q(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId], c);
    await q(`INSERT INTO order_events(order_id,type) VALUES($1,'ASSIGNED')`, [orderId], c);
  });
  await syncOrder(orderId);
  return orderId;
}

export function startDispatch() {
  new Worker('dispatch', (job) => offerNext(job.data.orderId), { connection: newRedis(), concurrency: 8 })
    .on('failed', (_, e) => console.error('dispatch', e.message));
  // Timeout state lives in Postgres, so it survives restarts and lost jobs.
  let busy = false, ticks = 0;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const expired = await q(`UPDATE offers SET status='EXPIRED' WHERE status='PENDING' AND expires_at<=now() RETURNING order_id`);
      for (const e of expired) await enqueue(e.order_id);
      if (++ticks % 3 === 0) {
        await dropOffline();
        const waiting = await q(`SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING') ORDER BY created_at LIMIT 200`);
        for (const w of waiting) await enqueue(w.id);
      }
    } catch (e) { console.error('sweeper', e.message); } finally { busy = false; }
  }, 1000);
}
