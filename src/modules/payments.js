const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const events = require('./events');
const { z, parse } = require('../lib/validate');
const { AppError, notFound } = require('../lib/errors');

const TOLERANCE_SEC = 300;
const hmac = (t, raw) => crypto.createHmac('sha256', config.webhookSecret).update(`${t}.`).update(raw).digest('hex');

// Header format: X-Signature: t=<unix seconds>,v1=<hex hmac of "t.rawBody">
function verifySignature(header, raw) {
  const match = /^t=(\d+),v1=([0-9a-fA-F]{64})$/.exec(String(header || '').replace(/\s/g, ''));
  if (!match) throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature header');
  const [, t, v1] = match;
  const expected = Buffer.from(hmac(t, raw), 'hex');
  if (!crypto.timingSafeEqual(expected, Buffer.from(v1, 'hex'))) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match');
  }
  // Old timestamps are rejected, so a captured request cannot be replayed later.
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SEC) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Signature timestamp is outside the allowed window');
  }
}

const eventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string(),
  data: z.object({ order_id: z.guid(), amount: z.number() }),
});

async function handle(header, raw) {
  verifySignature(header, raw);
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { throw new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'); }
  if (body?.type !== 'payment.succeeded') return { received: true, ignored: true };
  const event = parse(eventSchema, body);
  const { order_id: orderId, amount } = event.data;

  const result = await db.tx(async (c) => {
    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!order) throw notFound('Order');
    // The primary key on the event id makes processing exactly-once.
    const inserted = await c.query(
      'INSERT INTO payment_events (id, order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [event.id, orderId]);
    if (!inserted.rowCount) return { received: true, duplicate: true };
    if (Math.round(amount * 100) !== Math.round(Number(order.total) * 100)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total'); // rolls back
    }
    if (order.payment_status !== 'PENDING') return { received: true, duplicate: true };
    const status = order.status === 'CANCELLED' ? 'REFUND_REQUIRED' : 'PAID';
    await c.query('UPDATE orders SET payment_status = $2 WHERE id = $1', [orderId, status]);
    await events.record(c, orderId, 'PAID', { event_id: event.id });
    return { received: true, payment_status: status };
  });
  if (result.payment_status) events.changed(orderId);
  return result;
}

// The mock payment provider: builds a signed event and runs it through the same verification.
async function mockPay(orderId, amount) {
  const raw = Buffer.from(JSON.stringify({
    id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount },
  }));
  const t = Math.floor(Date.now() / 1000);
  return handle(`t=${t},v1=${hmac(t, raw)}`, raw);
}

module.exports = { handle, mockPay };
