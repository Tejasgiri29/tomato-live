// Dispatch: offer a READY order to the nearest rider with spare capacity.
//
// Why there can be no double assignment:
//  1. The order row is locked (FOR UPDATE) while we decide, and a partial unique index
//     allows only one PENDING offer per order.
//  2. The rider row is locked before counting their load. Load = active orders + pending
//     offers, so every offer reserves a slot.
//  3. Accept re-checks everything under the same locks.
const db = require('../db');
const config = require('../config');
const bus = require('../lib/bus');
const queue = require('./queue');
const locations = require('./locations');
const events = require('./events');
const { distanceKm } = require('../lib/geo');
const { notFound, conflict } = require('../lib/errors');

const RETRY_SEC = 3;
const GIVE_UP_MIN = 30;
const BATCH_DROP_KM = 1.5;

const loadSql = `
  SELECT u.id,
    (SELECT count(*) FROM orders o WHERE o.rider_id = u.id AND o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP'))
  + (SELECT count(*) FROM offers f WHERE f.rider_id = u.id AND f.status = 'PENDING') AS load,
    u.capacity
  FROM users u`;

async function dispatchOrder(c, orderId) {
  const { rows: [order] } = await c.query(
    `SELECT o.*, r.lat AS r_lat, r.lng AS r_lng FROM orders o JOIN users r ON r.id = o.restaurant_id
      WHERE o.id = $1 FOR UPDATE OF o`, [orderId]);
  if (!order || order.status !== 'READY' || order.rider_id) return;
  const pending = await c.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
  if (pending.rowCount) return;

  // Skip riders who already ignored this order recently; after 2 minutes they may get it again.
  const tried = await c.query(
    "SELECT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - interval '2 minutes'", [orderId]);
  const skip = new Set(tried.rows.map((r) => r.rider_id));

  const pickup = { lat: order.r_lat, lng: order.r_lng };
  let candidates = locations.nearby(pickup, config.radiusKm).filter((x) => !skip.has(x.riderId));

  if (candidates.length) {
    const ids = candidates.map((x) => x.riderId);
    const { rows } = await c.query(`${loadSql} WHERE u.id = ANY($1) AND u.role = 'rider'`, [ids]);
    const free = new Set(rows.filter((r) => Number(r.load) < r.capacity).map((r) => r.id));
    candidates = candidates.filter((x) => free.has(x.riderId));

    // Batching: prefer a rider already collecting from this restaurant for a nearby drop.
    const batch = await c.query(
      `SELECT rider_id, drop_lat AS lat, drop_lng AS lng FROM orders
        WHERE restaurant_id = $1 AND status = 'READY' AND rider_id = ANY($2)`,
      [order.restaurant_id, candidates.map((x) => x.riderId)]);
    const drop = { lat: order.drop_lat, lng: order.drop_lng };
    const batchable = new Set(batch.rows.filter((b) => distanceKm(b, drop) <= BATCH_DROP_KM).map((b) => b.rider_id));
    candidates.sort((a, b) => batchable.has(b.riderId) - batchable.has(a.riderId) || a.km - b.km);
  }

  for (const { riderId, km } of candidates) {
    // SKIP LOCKED: if another transaction is working on this rider, try the next one.
    const lock = await c.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED', [riderId]);
    if (!lock.rowCount) continue;
    const { rows: [r] } = await c.query(`${loadSql} WHERE u.id = $1`, [riderId]); // recount under lock
    if (Number(r.load) >= r.capacity) continue;

    const { rows: [offer] } = await c.query(
      `INSERT INTO offers (order_id, rider_id, expires_at)
       VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) RETURNING id`,
      [orderId, riderId, config.offerTimeoutSec]);
    await queue.enqueue(c, 'expire', offer.id, config.offerTimeoutSec);
    await events.record(c, orderId, 'OFFERED', { rider_id: riderId, km: Number(km.toFixed(2)) });
    return () => bus.emit(`offer:${riderId}`, offer.id);
  }

  // Nobody available: try again later.
  const { rows: [age] } = await c.query(
    `SELECT extract(epoch FROM now() - max(at)) AS s FROM order_events WHERE order_id = $1 AND type = 'READY'`, [orderId]);
  if (Number(age.s || 0) < GIVE_UP_MIN * 60) await queue.enqueue(c, 'dispatch', orderId, RETRY_SEC);
}

async function expireOffer(c, offerId) {
  const { rows: [found] } = await c.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
  if (!found) return;
  await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [found.order_id]); // lock order first
  const { rows: [offer] } = await c.query(
    "UPDATE offers SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING' RETURNING rider_id", [offerId]);
  if (!offer) return;
  await events.record(c, found.order_id, 'OFFER_EXPIRED', { rider_id: offer.rider_id });
  await queue.enqueue(c, 'dispatch', found.order_id);
}

async function acceptOffer(riderId, offerId) {
  const result = await db.tx(async (c) => {
    const { rows: [found] } = await c.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
    if (!found) throw notFound('Offer');
    // Lock order, then rider: the same order dispatch uses.
    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [found.order_id]);
    const { rows: [rider] } = await c.query('SELECT capacity FROM users WHERE id = $1 FOR NO KEY UPDATE', [riderId]);
    const { rows: [offer] } = await c.query(
      'SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1 FOR UPDATE', [offerId]);

    if (offer.status === 'ACCEPTED') return { order, repeat: true }; // safe to retry
    if (offer.status !== 'PENDING' || offer.late) throw conflict('OFFER_EXPIRED', 'This offer is no longer available');
    if (order.status !== 'READY' || order.rider_id) throw conflict('ORDER_UNAVAILABLE', 'Order is no longer available');
    const { rows: [n] } = await c.query(
      "SELECT count(*) FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')", [riderId]);
    if (Number(n.count) >= rider.capacity) throw conflict('CAPACITY_FULL', 'You are already at capacity');

    await c.query("UPDATE offers SET status = 'ACCEPTED' WHERE id = $1", [offerId]);
    await c.query('UPDATE orders SET rider_id = $1 WHERE id = $2 AND rider_id IS NULL', [riderId, order.id]);
    await events.record(c, order.id, 'ASSIGNED', { rider_id: riderId });
    return { order };
  });
  if (!result.repeat) events.changed(result.order.id);
  return { offer_id: offerId, order_id: result.order.id, rider_id: riderId, accepted: true };
}

// Safety net: queue any READY order that somehow has neither an offer nor a job.
async function requeueStranded() {
  const r = await db.query(
    `INSERT INTO jobs (type, ref)
     SELECT 'dispatch', o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.created_at > now() - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.ref = o.id AND j.type = 'dispatch')`);
  if (r.rowCount) queue.wake();
}

let onlineTimer = null;
function start() {
  queue.handlers.dispatch = dispatchOrder;
  queue.handlers.expire = expireOffer;
  // A rider coming online may unblock waiting orders (debounced).
  bus.on('rider-online', () => {
    if (onlineTimer) return;
    onlineTimer = setTimeout(() => {
      onlineTimer = null;
      requeueStranded().catch((e) => console.error('requeue:', e.message));
    }, 1000);
  });
}

const stop = () => {
  clearTimeout(onlineTimer);
  bus.removeAllListeners('rider-online');
};

module.exports = { start, stop, acceptOffer, requeueStranded };
