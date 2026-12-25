const s = { type: 'string' }, n = { type: 'number' };
const point = { type: 'object', properties: { lat: n, lng: n } };
const routes = [
  ['post', '/api/auth/register', { email: s, password: s, role: s, lat: n, lng: n }],
  ['post', '/api/auth/login', { email: s, password: s }],
  ['post', '/api/orders', { restaurant_id: s, items: { type: 'array', items: { type: 'object', properties: { name: s, price: n, qty: n } } }, dropoff: point }],
  ['get', '/api/orders/{id}'], ['post', '/api/orders/{id}/status', { status: s }], ['get', '/api/orders/{id}/track'],
  ['post', '/api/riders/{id}/location', { lat: n, lng: n }], ['get', '/api/riders/{id}/offers'],
  ['post', '/api/riders/{id}/offers/{offerId}/accept'],
  ['post', '/api/payments/webhook', { id: s, type: s, data: { type: 'object', properties: { order_id: s, amount: n } } }],
  ['post', '/api/support/ask', { question: s, order_id: s }], ['get', '/api/support/delays'],
  ['post', '/api/eval/actors', { riders: n, restaurants: n, customers: n, near: point, rider_capacity: n }],
];
const paths = {};
for (const [method, path, props] of routes) {
  const parameters = [...path.matchAll(/{(\w+)}/g)].map((m) => ({ in: 'path', name: m[1], required: true, schema: s }));
  if (path === '/api/orders') parameters.push({ in: 'header', name: 'Idempotency-Key', required: true, schema: s });
  if (path.endsWith('webhook')) parameters.push({ in: 'header', name: 'X-Signature', required: true, schema: s });
  (paths[path] ??= {})[method] = { parameters,
    ...(props && { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: props } } } } }),
    responses: { 200: { description: 'OK' }, 400: { description: '{ error: { code, message } }' } } };
}
export default { openapi: '3.0.3', info: { title: 'Tomato Live', version: '1.0.0' }, paths,
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }] };
