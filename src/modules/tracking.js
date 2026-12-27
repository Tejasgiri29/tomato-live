// Server-Sent Events: one long HTTP response per subscriber.
const bus = require('../lib/bus');
const orders = require('./orders');

async function track(req, res, orderId) {
  let details = await orders.getDetails(orderId);
  orders.assertCanSee(req.user, details.row);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let riderId = null;
  let closed = false;
  const send = (event, data) => !closed && res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  const summary = () => ({
    order_id: orderId,
    status: details.json.status,
    rider_id: details.json.rider_id,
    rider_location: details.json.rider_location,
    eta_seconds: details.json.eta_seconds,
  });

  const onRider = (pos) => send('location', {
    order_id: orderId, status: details.row.status, rider_id: riderId,
    rider_location: pos, eta_seconds: orders.etaFor(details.row, pos),
  });
  const follow = () => {
    const active = !['DELIVERED', 'CANCELLED'].includes(details.row.status);
    const next = active ? details.row.rider_id : null;
    if (next === riderId) return;
    if (riderId) bus.off(`rider:${riderId}`, onRider);
    riderId = next;
    if (riderId) bus.on(`rider:${riderId}`, onRider);
  };

  // Changes are processed one at a time so events keep their order.
  let chain = Promise.resolve();
  const refresh = (event) => {
    chain = chain.then(async () => {
      details = await orders.getDetails(orderId);
      if (closed) return;
      follow();
      send(event, summary());
    }).catch((e) => console.error('track:', e.message));
  };
  const onOrder = () => refresh('status');

  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
  bus.on(`order:${orderId}`, onOrder);
  res.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
    bus.off(`order:${orderId}`, onOrder);
    if (riderId) bus.off(`rider:${riderId}`, onRider);
  });
  refresh('snapshot'); // re-read after subscribing so no change is missed
}

module.exports = { track };
