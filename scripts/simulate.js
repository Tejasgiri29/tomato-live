// Creates 200 orders and 100 moving riders against a running server and checks for double assignment.
// Usage: npm run simulate            (local)
//        BASE_URL=https://your-app.onrender.com npm run simulate
require('dotenv').config({ quiet: true });
const crypto = require('crypto');

const BASE = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const RIDERS = Number(process.env.RIDERS || 100);
const ORDERS = Number(process.env.ORDERS || 200);
const CENTER = { lat: 12.9716 + Math.random() * 0.02, lng: 77.5946 + Math.random() * 0.02 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function main() {
  const { body: a } = await api('POST', '/api/eval/actors', null,
    { riders: RIDERS, restaurants: 10, customers: ORDERS, near: CENTER, rider_capacity: 2 });
  if (!a.riders) throw new Error(`eval hook failed: ${JSON.stringify(a)}`);
  console.log(`created ${a.riders.length} riders, ${a.customers.length} customers`);

  const riders = a.riders.map((r) => ({ ...r, pos: { ...CENTER }, active: new Map() }));
  const assigned = new Map(); // orderId -> riderId
  let doubles = 0, overCapacity = 0, delivered = 0, done = false;

  async function riderLoop(r) {
    let lastPing = 0;
    while (!done) {
      if (Date.now() - lastPing >= 5000) {
        r.pos = { lat: r.pos.lat + (Math.random() - 0.5) * 0.001, lng: r.pos.lng + (Math.random() - 0.5) * 0.001 };
        await api('POST', `/api/riders/${r.id}/location`, r.token, r.pos);
        lastPing = Date.now();
      }
      const { body } = await api('GET', `/api/riders/${r.id}/offers`, r.token);
      for (const o of body.offers || []) {
        const res = await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
        if (res.status !== 200) continue;
        if (assigned.has(o.order_id) && assigned.get(o.order_id) !== r.id) doubles++;
        assigned.set(o.order_id, r.id);
        r.active.set(o.order_id, Date.now());
        if (r.active.size > r.capacity) overCapacity++;
      }
      for (const [orderId, since] of r.active) {
        if (Date.now() - since < 4000) continue;
        await api('POST', `/api/orders/${orderId}/status`, r.token, { status: 'PICKED_UP' });
        r.active.delete(orderId); // free before the server frees the slot
        const res = await api('POST', `/api/orders/${orderId}/status`, r.token, { status: 'DELIVERED' });
        if (res.status === 200) delivered++;
      }
      await sleep(1000);
    }
  }

  async function placeOrder(i) {
    const c = a.customers[i];
    const shop = a.restaurants[i % a.restaurants.length];
    const { body: order } = await api('POST', '/api/orders', c.token,
      { restaurant_id: shop.id, items: [{ name: 'Meal', qty: 1, price: 150 }] }, { 'Idempotency-Key': crypto.randomUUID() });
    await api('POST', '/api/payments/mock', c.token, { order_id: order.id });
    await api('POST', `/api/orders/${order.id}/status`, shop.token, { status: 'ACCEPTED' });
    await api('POST', `/api/orders/${order.id}/status`, shop.token, { status: 'READY' });
  }

  const loops = riders.map(riderLoop);
  await sleep(2000);
  const started = Date.now();
  for (let i = 0; i < ORDERS; i += 10) {
    await Promise.all(Array.from({ length: Math.min(10, ORDERS - i) }, (_, j) => placeOrder(i + j)));
    await sleep(1000);
  }
  while (delivered < ORDERS && Date.now() - started < 180_000) await sleep(1000);
  done = true;
  await Promise.all(loops);
  console.log({ orders: ORDERS, assigned: assigned.size, delivered, double_assignments: doubles,
    capacity_violations: overCapacity, seconds: Math.round((Date.now() - started) / 1000) });
  process.exit(doubles || overCapacity || delivered < ORDERS ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
