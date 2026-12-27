const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('./db');
const config = require('./config');
const { z, parse, point, lat, lng, id } = require('./lib/validate');
const { auth, sign } = require('./lib/auth');
const { rateLimit } = require('./lib/rateLimit');
const { AppError, notFound, forbidden, conflict } = require('./lib/errors');
const orders = require('./modules/orders');
const dispatch = require('./modules/dispatch');
const locations = require('./modules/locations');
const payments = require('./modules/payments');
const support = require('./modules/support');
const tracking = require('./modules/tracking');
const actors = require('./modules/actors');

const router = express.Router();
const authLimit = rateLimit({ max: 30, windowMs: 60_000 });
const supportLimit = rateLimit({ max: 20, windowMs: 60_000, key: (req) => req.user.id });

// A rider may only act as themselves (admin may act for anyone).
function self(req) {
  const riderId = id(req.params.id, 'Rider');
  if (req.user.role !== 'admin' && req.user.id !== riderId) throw forbidden('You can only act as yourself');
  return riderId;
}

// ---- Auth ----
const registerInput = z.object({
  email: z.email(),
  password: z.string().min(8).max(72),
  name: z.string().min(1).max(100),
  role: z.enum(['customer', 'restaurant', 'rider']), // admins cannot self-register
  lat: lat.optional(),
  lng: lng.optional(),
  capacity: z.number().int().min(1).max(5).optional(),
}).refine((v) => v.role !== 'restaurant' || (v.lat !== undefined && v.lng !== undefined),
  { message: 'Restaurants need lat and lng', path: ['lat'] });

router.post('/auth/register', authLimit, async (req, res) => {
  const user = await actors.createUser(db.pool, parse(registerInput, req.body));
  if (!user) throw conflict('EMAIL_TAKEN', 'That email is already registered');
  res.status(201).json({ user, token: sign(user) });
});

router.post('/auth/login', authLimit, async (req, res) => {
  const { email, password } = parse(z.object({ email: z.string(), password: z.string() }), req.body);
  const { rows: [u] } = await db.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
  if (!u || !(await bcrypt.compare(password, u.password_hash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
  }
  res.json({ user: { id: u.id, role: u.role, name: u.name, email: u.email }, token: sign(u) });
});

router.get('/restaurants', auth(), async (req, res) => {
  const { rows } = await db.query(
    "SELECT id, name, lat, lng FROM users WHERE role = 'restaurant' AND email NOT LIKE '%@eval.test' LIMIT 100");
  res.json({ restaurants: rows });
});

// ---- Orders ----
router.post('/orders', auth('customer'), async (req, res) => {
  const { order, replayed } = await orders.createOrder(req.user.id, req.get('Idempotency-Key'), req.body);
  if (replayed) res.set('Idempotent-Replayed', 'true');
  res.status(replayed ? 200 : 201).json(order);
});

router.get('/orders/:id', auth(), async (req, res) => {
  const orderId = id(req.params.id, 'Order');
  const details = await orders.getDetails(orderId);
  orders.assertCanSee(req.user, details.row);
  res.json({ ...details.json, timeline: await orders.timeline(orderId) });
});

router.post('/orders/:id/status', auth(), async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(Object.keys(orders.TRANSITIONS)) }), req.body);
  res.json(await orders.changeStatus(req.user, id(req.params.id, 'Order'), status));
});

router.get('/orders/:id/track', auth('customer', 'admin'), async (req, res) => {
  await tracking.track(req, res, id(req.params.id, 'Order'));
});

// ---- Riders ----
router.post('/riders/:id/location', auth('rider', 'admin'), (req, res) => {
  const riderId = self(req);
  const p = parse(point, req.body);
  locations.ping(riderId, p.lat, p.lng); // memory only; flushed to the database in bulk
  res.status(202).json({ ok: true });
});

router.get('/riders/:id/offers', auth('rider', 'admin'), async (req, res) => {
  const { rows } = await db.query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers
      WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`, [self(req)]);
  res.json({ offers: rows });
});

router.post('/riders/:id/offers/:offerId/accept', auth('rider', 'admin'), async (req, res) => {
  res.json(await dispatch.acceptOffer(self(req), id(req.params.offerId, 'Offer')));
});

// Batched route: all pickups first, then drops, nearest next stop each time.
router.get('/riders/:id/route', auth('rider', 'admin'), async (req, res) => {
  const riderId = self(req);
  const { rows } = await db.query(
    `SELECT o.id, o.status, o.drop_lat, o.drop_lng, r.lat, r.lng FROM orders o JOIN users r ON r.id = o.restaurant_id
      WHERE o.rider_id = $1 AND o.status IN ('READY','PICKED_UP')`, [riderId]);
  const { distanceKm } = require('./lib/geo');
  let here = locations.get(riderId) || rows[0];
  const stops = [];
  const visit = (list) => {
    while (list.length) {
      list.sort((a, b) => distanceKm(here, a) - distanceKm(here, b));
      here = list.shift();
      stops.push(here);
    }
  };
  visit(rows.filter((o) => o.status === 'READY').map((o) => ({ type: 'pickup', order_id: o.id, lat: o.lat, lng: o.lng })));
  visit(rows.map((o) => ({ type: 'drop', order_id: o.id, lat: o.drop_lat, lng: o.drop_lng })));
  res.json({ rider_id: riderId, stops });
});

// ---- Payments ----
// (The webhook itself is registered in app.js because it needs the raw body.)
if (config.enableEval) {
  router.post('/payments/mock', auth('customer', 'admin'), async (req, res) => {
    const { order_id: orderId } = parse(z.object({ order_id: z.guid() }), req.body);
    const details = await orders.getDetails(orderId);
    orders.assertCanSee(req.user, details.row);
    res.json(await payments.mockPay(orderId, Number(details.row.total)));
  });
}

// ---- Support ----
router.post('/support/ask', auth('customer', 'admin'), supportLimit, async (req, res) => {
  const input = parse(z.object({ question: z.string().min(1).max(500), order_id: z.guid().optional() }), req.body);
  res.json(await support.ask(req.user, input.question, input.order_id));
});

router.get('/admin/delays', auth('admin'), async (req, res) => {
  res.json(await support.delayReport());
});

// ---- Test hook ----
if (config.enableEval) {
  const count = z.number().int().min(0).max(500).default(0);
  const input = z.object({
    riders: count, restaurants: count, customers: count,
    near: point, rider_capacity: z.number().int().min(1).max(10).default(2),
  });
  router.post('/eval/actors', async (req, res) => {
    const b = parse(input, req.body);
    const make = async (role, n) => (await actors.createEvalActors(role, n, b.near, b.rider_capacity))
      .map((u) => ({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity: b.rider_capacity }) }));
    res.status(201).json({
      riders: await make('rider', b.riders),
      restaurants: await make('restaurant', b.restaurants),
      customers: await make('customer', b.customers),
    });
  });
}

router.use(() => { throw notFound('Route'); });

module.exports = router;
