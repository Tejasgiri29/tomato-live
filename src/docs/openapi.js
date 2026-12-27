const str = { type: 'string' };
const num = { type: 'number' };
const int = { type: 'integer' };
const obj = (properties, required) => ({ type: 'object', properties, ...(required && { required }) });
const point = obj({ lat: num, lng: num }, ['lat', 'lng']);
const pathParam = (name) => ({ name, in: 'path', required: true, schema: str });

function op(tag, summary, { body, params = [], roles, success = 200, headers = [], description } = {}) {
  return {
    tags: [tag], summary,
    description: [roles ? `Roles: ${roles}.` : 'No JWT needed.', description].filter(Boolean).join(' '),
    ...(roles ? { security: [{ bearer: [] }] } : {}),
    parameters: [...params.map(pathParam), ...headers.map((h) => ({ name: h, in: 'header', required: true, schema: str }))],
    ...(body && { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
    responses: {
      [success]: { description: 'Success' },
      default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
}

module.exports = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API', version: '1.0.0',
    description: 'Order dispatch and live tracking. Flow: register/login, create order, pay, restaurant ACCEPTED then READY, rider sends location, accepts offer, PICKED_UP, DELIVERED.',
  },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { Error: obj({ error: obj({ code: str, message: str, details: { type: 'array', items: {} } }) }) },
  },
  paths: {
    '/api/auth/register': { post: op('Auth', 'Register', { success: 201, body: obj({ email: str, password: str, name: str, role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, lat: num, lng: num, capacity: int }, ['email', 'password', 'name', 'role']) }) },
    '/api/auth/login': { post: op('Auth', 'Login', { body: obj({ email: str, password: str }, ['email', 'password']) }) },
    '/api/restaurants': { get: op('Orders', 'List restaurants', { roles: 'any' }) },
    '/api/orders': { post: op('Orders', 'Create order (idempotent)', { roles: 'customer', success: 201, headers: ['Idempotency-Key'], description: 'A repeat with the same key returns the same order with status 200. drop defaults to the customer location.', body: obj({ restaurant_id: str, items: { type: 'array', items: obj({ name: str, qty: int, price: num }, ['name']) }, drop: point }, ['restaurant_id', 'items']) }) },
    '/api/orders/{id}': { get: op('Orders', 'Order with status, total, ETA and timeline', { roles: 'owner or admin', params: ['id'] }) },
    '/api/orders/{id}/status': { post: op('Orders', 'Change status', { roles: 'restaurant, rider, customer (cancel), admin', params: ['id'], description: 'PLACED>ACCEPTED>READY>PICKED_UP>DELIVERED. CANCELLED: customer from PLACED, restaurant from PLACED or ACCEPTED, admin also from READY. ACCEPTED needs payment.', body: obj({ status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }, ['status']) }) },
    '/api/orders/{id}/track': { get: op('Tracking', 'Live updates (Server-Sent Events)', { roles: 'owner customer or admin', params: ['id'], description: 'Events: snapshot, status, location. Each has order_id, status, rider_location, eta_seconds. ?token= is accepted for EventSource.' }) },
    '/api/riders/{id}/location': { post: op('Riders', 'Location ping (every 5 s)', { roles: 'that rider', params: ['id'], success: 202, body: point }) },
    '/api/riders/{id}/offers': { get: op('Riders', 'Pending offers', { roles: 'that rider', params: ['id'] }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('Riders', 'Accept an offer within 30 s', { roles: 'that rider', params: ['id', 'offerId'] }) },
    '/api/riders/{id}/route': { get: op('Riders', 'Batched stop order', { roles: 'that rider', params: ['id'] }) },
    '/api/payments/webhook': { post: op('Payments', 'Signed payment webhook', { headers: ['X-Signature'], description: 'X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "t.rawBody")>. Timestamp tolerance 5 minutes. Repeated event ids return duplicate:true and change nothing.', body: obj({ id: str, type: str, data: obj({ order_id: str, amount: num }) }) }) },
    '/api/payments/mock': { post: op('Payments', 'Mock provider: pay an order (eval flag)', { roles: 'owner customer or admin', body: obj({ order_id: str }, ['order_id']) }) },
    '/api/support/ask': { post: op('Support', 'Ask about an order', { roles: 'customer or admin', body: obj({ question: str, order_id: str }, ['question']) }) },
    '/api/admin/delays': { get: op('Support', 'Delay reasons for ops', { roles: 'admin' }) },
    '/api/eval/actors': { post: op('Eval', 'Create test actors (eval flag)', { success: 201, body: obj({ riders: int, restaurants: int, customers: int, near: point, rider_capacity: int }, ['near']) }) },
  },
};
