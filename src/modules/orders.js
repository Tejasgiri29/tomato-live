const crypto = require('crypto');
const db = require('../db');
const queue = require('./queue');
const locations = require('./locations');
const events = require('./events');
const { travelSeconds } = require('../lib/geo');
const { z, parse, point } = require('../lib/validate');
const { AppError, notFound, forbidden, conflict } = require('../lib/errors');

// The state machine. Anything not listed here is illegal.
// Value = roles that may make that move (admin is included where it makes sense).
const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};
const PREP_SEC = 15 * 60;

const orderInput = z.object({
  restaurant_id: z.guid(),
  items: z.array(z.object({
    name: z.string().min(1).max(100),
    qty: z.number().int().min(1).max(50).default(1),
    price: z.number().min(0).max(100000).default(100),
  })).min(1).max(50),
  drop: point.optional(),
});

async function createOrder(customerId, key, body) {
  if (!key || key.length > 200) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (1-200 characters)');
  }
  const input = parse(orderInput, body);
  const hash = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');

  return db.tx(async (c) => {
    const replay = async () => {
      const { rows: [o] } = await c.query(
        'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
      if (o && o.request_hash !== hash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was already used with a different request');
      }
      return o && { order: toJson(o), replayed: true };
    };
    const existing = await replay();
    if (existing) return existing;

    const { rows: [restaurant] } = await c.query(
      "SELECT 1 FROM users WHERE id = $1 AND role = 'restaurant'", [input.restaurant_id]);
    if (!restaurant) throw notFound('Restaurant');
    let drop = input.drop;
    if (!drop) {
      const { rows: [me] } = await c.query('SELECT lat, lng FROM users WHERE id = $1', [customerId]);
      if (me?.lat == null) throw new AppError(400, 'VALIDATION_ERROR', 'drop {lat,lng} is required');
      drop = me;
    }
    const total = input.items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.qty, 0) / 100;

    // If a parallel request with the same key wins the race, this inserts nothing.
    const { rows: [order] } = await c.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customerId, input.restaurant_id, JSON.stringify(input.items), total, drop.lat, drop.lng, key, hash]);
    if (!order) return replay();
    await events.record(c, order.id, 'PLACED');
    return { order: toJson(order), replayed: false };
  });
}

function toJson(o) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    created_at: o.created_at,
  };
}

async function changeStatus(user, orderId, to) {
  const order = await db.tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o) throw notFound('Order');
    assertCanSee(user, o);
    const roles = TRANSITIONS[o.status][to];
    if (!roles) throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${o.status} to ${to}`);
    if (!roles.includes(user.role)) throw forbidden(`A ${user.role} cannot move ${o.status} to ${to}`);
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds');
    }
    if (to === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER', 'No rider is assigned to this order yet');

    const { rows: [updated] } = await c.query(
      `UPDATE orders SET status = $2,
         payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_REQUIRED' ELSE payment_status END
       WHERE id = $1 RETURNING *`, [orderId, to]);
    await events.record(c, orderId, to, { by: user.role });
    if (to === 'READY') await queue.enqueue(c, 'dispatch', orderId); // never dispatched inside the request
    if (to === 'CANCELLED') {
      await c.query("UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    }
    return updated;
  });
  if (to === 'READY') queue.wake();
  events.changed(orderId);
  return toJson(order);
}

function assertCanSee(user, o) {
  const ok = user.role === 'admin'
    || (user.role === 'customer' && o.customer_id === user.id)
    || (user.role === 'restaurant' && o.restaurant_id === user.id)
    || (user.role === 'rider' && o.rider_id === user.id);
  if (!ok) throw forbidden('This order does not belong to you');
}

// Seconds until delivery, from the current status and the rider's last position.
function eta(o, restaurant, rider, acceptedAt) {
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  if (o.status === 'DELIVERED') return 0;
  if (o.status === 'CANCELLED') return null;
  if (o.status === 'PICKED_UP') return travelSeconds(rider || restaurant, drop);
  const elapsed = acceptedAt ? (Date.now() - new Date(acceptedAt)) / 1000 : 0;
  const prep = o.status === 'READY' ? 0 : Math.max(Math.round(PREP_SEC - elapsed), 60);
  const toRestaurant = rider ? travelSeconds(rider, restaurant) : 5 * 60;
  return Math.max(prep, toRestaurant) + travelSeconds(restaurant, drop);
}

// Order plus everything a customer wants to know right now.
async function getDetails(orderId) {
  const { rows: [o] } = await db.query(
    `SELECT o.*, r.lat AS r_lat, r.lng AS r_lng, r.name AS restaurant_name,
       (SELECT at FROM order_events WHERE order_id = o.id AND type = 'ACCEPTED' LIMIT 1) AS accepted_at
     FROM orders o JOIN users r ON r.id = o.restaurant_id WHERE o.id = $1`, [orderId]);
  if (!o) throw notFound('Order');
  const rider = o.rider_id ? locations.get(o.rider_id) : null;
  return {
    row: o,
    json: {
      ...toJson(o),
      restaurant_name: o.restaurant_name,
      rider_location: rider,
      eta_seconds: eta(o, { lat: o.r_lat, lng: o.r_lng }, rider, o.accepted_at),
    },
  };
}

// Recompute ETA for a new rider position without touching the database.
const etaFor = (row, rider) => eta(row, { lat: row.r_lat, lng: row.r_lng }, rider, row.accepted_at);

async function timeline(orderId) {
  const { rows } = await db.query('SELECT type, at FROM order_events WHERE order_id = $1 ORDER BY id', [orderId]);
  return rows;
}

module.exports = { TRANSITIONS, createOrder, changeStatus, getDetails, etaFor, timeline, assertCanSee, toJson };
