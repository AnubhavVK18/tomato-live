import { q } from './core.js';
import { getOrder } from './orders.js';

// Delay reason is computed from timestamps, never guessed by the model.
export async function classify(o) {
  const at = Object.fromEntries((await q(`SELECT type, at FROM order_events WHERE order_id=$1 ORDER BY at`, [o.id])).map((e) => [e.type, e.at]));
  const late = (since, mins, reason) => ((Date.now() - since) / 60000 > mins ? reason : 'ON_TIME');
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'NOT_APPLICABLE';
  if (o.payment_status === 'PENDING') return 'AWAITING_PAYMENT';
  if (o.status === 'PLACED') return late(at.PAID, 5, 'RESTAURANT_NOT_ACCEPTING');
  if (o.status === 'ACCEPTED') return late(at.ACCEPTED, 20, 'KITCHEN_DELAY');
  if (o.status === 'READY' && !o.rider_id) return late(at.READY, 2, 'NO_RIDER_AVAILABLE');
  if (o.status === 'READY') return late(at.ASSIGNED, 15, 'RIDER_SLOW_TO_PICKUP');
  return late(at.PICKED_UP, 30, 'DELIVERY_TRAVEL_DELAY');
}

const tools = [
  { name: 'list_my_orders', description: "List the customer's recent orders.", input_schema: { type: 'object', properties: {} } },
  { name: 'get_order_status', description: 'Real status, ETA and delay reason of one order.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
];

async function facts(user, orderId) {
  const o = await getOrder(orderId, user); // enforces ownership
  return { order_id: o.id, status: o.status, payment_status: o.payment_status, rider_assigned: !!o.rider_id,
    eta_seconds: o.eta_seconds, delay_reason: await classify(o) };
}
const recent = (user) => q(`SELECT id, status, created_at FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 5`, [user.id]);

const template = (f) => f
  ? `Order ${f.order_id} is ${f.status}. Payment: ${f.payment_status}. ` +
    (f.eta_seconds ? `ETA about ${Math.ceil(f.eta_seconds / 60)} min. ` : 'No live ETA yet. ') + `Delay check: ${f.delay_reason}.`
  : 'I could not find an order for your account.';

async function askModel(user, question, orderId, used) {
  const messages = [{ role: 'user', content: orderId ? `${question}\n(order_id: ${orderId})` : question }];
  for (let turn = 0; turn < 4; turn++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: process.env.AI_MODEL || 'claude-haiku-5-5', max_tokens: 500, tools, messages,
        system: 'You are Tomato order support. Answer only from tool results. Call a tool before stating anything about an order. Never invent a status, time or reason.' }),
    });
    if (!res.ok) throw new Error(`AI API ${res.status}`);
    const msg = await res.json();
    const calls = msg.content.filter((b) => b.type === 'tool_use');
    if (!calls.length) return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
    messages.push({ role: 'assistant', content: msg.content });
    const results = [];
    for (const call of calls) {
      let out;
      try { out = call.name === 'get_order_status' ? await facts(user, call.input.order_id) : await recent(user); }
      catch { out = { error: 'Order not found' }; }
      used.push({ name: call.name, result: out });
      results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(out) });
    }
    messages.push({ role: 'user', content: results });
  }
  throw new Error('Too many tool turns');
}

export async function ask(user, { question, order_id }) {
  if (order_id) await getOrder(order_id, user);
  const target = order_id ?? (await recent(user))[0]?.id;
  const f = target ? await facts(user, target) : null;
  const fallback = { answer: template(f), order: f, source: 'template' };
  if (!process.env.ANTHROPIC_API_KEY) return fallback;
  try {
    const used = [];
    const answer = await askModel(user, question, order_id, used);
    // Reject answers with no tool call, or naming a status no tool returned.
    const seen = JSON.stringify(used).toUpperCase();
    const said = answer.toUpperCase().replace(/PICKED UP/g, 'PICKED_UP')
      .match(/\b(PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED)\b/g) ?? [];
    if (!used.length || said.some((s) => !seen.includes(s))) return fallback;
    return { answer, order: f, source: 'ai', tool_calls: used.map((u) => u.name) };
  } catch (e) { console.error(e.message); return fallback; }
}
