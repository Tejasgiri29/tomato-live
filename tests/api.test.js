// Integration tests. Needs DATABASE_URL (or TEST_DATABASE_URL). Use a separate test database.
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.ENABLE_EVAL = 'true';
process.env.OFFER_TIMEOUT_SEC = '2';
process.env.LLM_API_KEY = '';
process.env.JWT_SECRET ||= 'test-secret';
process.env.PAYMENT_WEBHOOK_SECRET ||= 'test-webhook-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { start } = require('../src/server');

let base, stop;
// A fresh random spot per run, so riders from other tests or runs are never "nearby".
const area = () => ({ lat: Math.random() * 100 - 50, lng: Math.random() * 300 - 150 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const actors = async (near, riders, customers = 1, capacity = 2) =>
  (await api('POST', '/api/eval/actors', { body: { riders, restaurants: 1, customers, near, rider_capacity: capacity } })).body;

const newOrder = (a, customer = a.customers[0], key = crypto.randomUUID()) =>
  api('POST', '/api/orders', {
    token: customer.token, headers: { 'Idempotency-Key': key },
    body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', qty: 2, price: 80 }] },
  });
const setStatus = (who, orderId, status) => api('POST', `/api/orders/${orderId}/status`, { token: who.token, body: { status } });
const pay = (a, orderId, customer = a.customers[0]) => api('POST', '/api/payments/mock', { token: customer.token, body: { order_id: orderId } });
async function readyOrder(a, customer = a.customers[0]) {
  const { body: order } = await newOrder(a, customer);
  await pay(a, order.id, customer);
  await setStatus(a.restaurants[0], order.id, 'ACCEPTED');
  await setStatus(a.restaurants[0], order.id, 'READY');
  return order;
}
const ping = (rider, p) => api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: p });
const offers = async (rider) => (await api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers;
const accept = (rider, offerId) => api('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token });
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(100);
  }
}

before(async () => {
  const s = await start(0);
  stop = s.stop;
  base = `http://127.0.0.1:${s.port}`;
});
after(async () => stop());

test('order creation is idempotent, even in parallel', async () => {
  const a = await actors(area(), 0);
  const key = crypto.randomUUID();
  const results = await Promise.all(Array.from({ length: 8 }, () => newOrder(a, a.customers[0], key)));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results[0].body.total, 160);
});

test('illegal transitions, unpaid accept, roles and error format', async () => {
  const a = await actors(area(), 0, 2);
  const { body: order } = await newOrder(a);
  assert.equal((await setStatus(a.restaurants[0], order.id, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await setStatus(a.restaurants[0], order.id, 'DELIVERED')).status, 409);
  assert.equal((await setStatus(a.customers[0], order.id, 'ACCEPTED')).status, 403);
  assert.equal((await api('GET', `/api/orders/${order.id}`, { token: a.customers[1].token })).status, 403);
  assert.equal((await api('GET', `/api/orders/${order.id}`)).status, 401);
  assert.equal((await api('POST', '/api/orders', { token: a.customers[0].token, body: {} })).status, 400);
  assert.equal((await api('POST', '/api/auth/login', { body: '{bad' })).body.error.code, 'INVALID_JSON');
});

test('webhook: forged, stale and replayed events', async () => {
  const a = await actors(area(), 0);
  const { body: order } = await newOrder(a);
  const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 160 } });
  const send = (secret, t = Math.floor(Date.now() / 1000)) => api('POST', '/api/payments/webhook', {
    body: raw, headers: { 'X-Signature': `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}` },
  });
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  assert.equal((await send('wrong')).status, 401);
  assert.equal((await send(secret, Math.floor(Date.now() / 1000) - 3600)).status, 401);
  assert.equal((await send(secret)).body.payment_status, 'PAID');
  assert.equal((await send(secret)).body.duplicate, true);
});

test('expired offer moves to the next rider and a late accept fails', async () => {
  const where = area();
  const a = await actors(where, 2);
  const [near, far] = a.riders;
  await ping(near, where);
  await ping(far, { lat: where.lat + 0.02, lng: where.lng });
  const order = await readyOrder(a);
  const first = await waitFor(async () => (await offers(near))[0]);
  assert.equal(first.order_id, order.id);
  const second = await waitFor(async () => (await offers(far))[0]);
  assert.equal((await accept(near, first.offer_id)).body.error.code, 'OFFER_EXPIRED');
  assert.equal((await accept(far, second.offer_id)).status, 200);
  assert.equal((await accept(far, second.offer_id)).status, 200, 'retry is safe');
});

test('parallel dispatch: one rider per order, capacity never exceeded', async () => {
  const where = area();
  const a = await actors(where, 5, 20, 2);
  await Promise.all(a.riders.map((r) => ping(r, where)));
  const orders = await Promise.all(a.customers.map((c) => readyOrder(a, c)));
  const winners = new Map();
  for (let round = 0; round < 15; round++) {
    await Promise.all(a.riders.map(async (r) => {
      for (const o of await offers(r)) {
        const results = await Promise.all([accept(r, o.offer_id), accept(r, o.offer_id)]);
        if (results.some((x) => x.status === 200)) winners.set(o.order_id, r.id);
      }
    }));
    await sleep(100);
  }
  const load = {};
  for (const riderId of winners.values()) load[riderId] = (load[riderId] || 0) + 1;
  assert.equal(winners.size, 10, '5 riders x capacity 2');
  assert.ok(Object.values(load).every((n) => n <= 2));
  for (const o of orders) {
    const { body } = await api('GET', `/api/orders/${o.id}`, { token: a.customers[orders.indexOf(o)].token });
    assert.equal(body.rider_id ?? null, winners.get(o.id) ?? null);
  }
  // Cancel the orders so the worker stops retrying the ones left without a rider.
  const boss = { token: await adminToken() };
  for (const o of orders) await setStatus(boss, o.id, 'CANCELLED');
});

let admin;
async function adminToken() {
  admin ||= (await api('POST', '/api/auth/login', {
    body: { email: 'admin@demo.test', password: process.env.DEMO_PASSWORD || 'Demo@1234' },
  })).body.token;
  return admin;
}

test('tracking stream, ETA and grounded support answer', async () => {
  const where = area();
  const a = await actors(where, 1);
  const [rider] = a.riders;
  await ping(rider, where);
  const order = await readyOrder(a);
  const offer = await waitFor(async () => (await offers(rider))[0]);

  const controller = new AbortController();
  const res = await fetch(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`, { signal: controller.signal });
  let text = '';
  const reading = (async () => {
    for await (const chunk of res.body) text += Buffer.from(chunk).toString();
  })().catch(() => {});
  await waitFor(() => text.includes('event: snapshot'));
  await accept(rider, offer.offer_id);
  await waitFor(() => text.includes('event: status'));
  await ping(rider, { lat: where.lat + 0.001, lng: where.lng });
  await waitFor(() => text.includes('event: location'));
  assert.match(text, /"eta_seconds":\d+/);
  controller.abort();
  await reading;

  const { body } = await api('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'where is my order?' } });
  assert.equal(body.status, 'READY');
  assert.doesNotMatch(body.answer, /delivered/i);
  assert.equal((await setStatus(rider, order.id, 'PICKED_UP')).body.status, 'PICKED_UP');
  assert.equal((await setStatus(rider, order.id, 'DELIVERED')).body.status, 'DELIVERED');
});
