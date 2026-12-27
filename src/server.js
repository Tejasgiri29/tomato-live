const app = require('./app');
const config = require('./config');
const db = require('./db');
const queue = require('./modules/queue');
const dispatch = require('./modules/dispatch');
const locations = require('./modules/locations');
const { seedDemo } = require('./modules/actors');

async function start(port = config.port) {
  await db.migrate();
  await seedDemo();
  await locations.load();
  dispatch.start();
  queue.start();
  await dispatch.requeueStranded();
  const server = await new Promise((resolve) => { const s = app.listen(port, () => resolve(s)); });

  const stop = async () => {
    server.closeAllConnections();
    server.close();
    dispatch.stop();
    await queue.stop();
    await locations.flush();
    await db.pool.end();
  };
  return { server, stop, port: server.address().port };
}

if (require.main === module) {
  start().then(({ port, stop }) => {
    console.log(`Tomato Live listening on http://localhost:${port}  (docs: /docs)`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop().finally(() => process.exit(0)));
  }).catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { start };
