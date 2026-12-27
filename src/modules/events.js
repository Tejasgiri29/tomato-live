// Order history (used by tracking, support and delay reasons).
const bus = require('../lib/bus');

const record = (client, orderId, type, detail = null) =>
  client.query('INSERT INTO order_events (order_id, type, detail) VALUES ($1,$2,$3)', [orderId, type, detail]);

// Tell live subscribers that an order changed. Call only after COMMIT.
const changed = (orderId) => bus.emit(`order:${orderId}`);

module.exports = { record, changed };
