// A small job queue stored in Postgres. HTTP handlers only insert jobs; the worker loop runs them.
// A job is deleted and processed in ONE transaction: if processing fails or the server dies,
// the delete rolls back and the job runs again. FOR UPDATE SKIP LOCKED stops two workers
// taking the same job.
const db = require('../db');

const handlers = {};
let running = false;
let timer = null;
let kicked = false;
let inLoop = false;

// client may be a transaction, so the job is saved together with the change that caused it.
async function enqueue(client, type, ref, delaySec = 0) {
  await client.query(
    'INSERT INTO jobs (type, ref, run_at) VALUES ($1, $2, now() + make_interval(secs => $3))',
    [type, ref, delaySec]);
}

async function runOne() {
  return db.tx(async (c) => {
    const { rows } = await c.query(
      `DELETE FROM jobs WHERE id = (SELECT id FROM jobs WHERE run_at <= now()
         ORDER BY run_at, id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING type, ref`);
    if (!rows[0]) return null;
    const { type, ref } = rows[0];
    await c.query('SAVEPOINT job');
    try {
      return { after: await handlers[type](c, ref) };
    } catch (e) {
      // Put a failing job back with a delay so it cannot block the jobs behind it.
      console.error(`job ${type} ${ref}:`, e.message);
      await c.query('ROLLBACK TO SAVEPOINT job');
      await enqueue(c, type, ref, 5);
      return {};
    }
  });
}

async function drain() {
  for (;;) {
    const job = await runOne();
    if (!job) return;
    if (job.after) job.after(); // notifications run only after COMMIT
  }
}

async function loop() {
  if (!running || inLoop) return;
  inLoop = true;
  clearTimeout(timer);
  let sleepMs = 2000;
  try {
    do {
      kicked = false;
      await Promise.all([drain(), drain(), drain()]);
    } while (kicked && running);
    // Sleep until the next job is due. With no jobs, sleep long so a free database can suspend.
    const { rows } = await db.query('SELECT extract(epoch FROM min(run_at) - now()) AS s FROM jobs');
    sleepMs = rows[0].s === null ? 10 * 60_000 : Math.min(Math.max(Number(rows[0].s) * 1000, 100), 10 * 60_000);
  } catch (e) {
    console.error('worker:', e.message);
  }
  inLoop = false;
  if (running) timer = setTimeout(loop, kicked ? 0 : sleepMs);
}

// Call after committing a new job so it runs immediately.
function wake() {
  kicked = true;
  if (!inLoop) setImmediate(loop);
}

function start() { running = true; wake(); }
async function stop() {
  running = false;
  clearTimeout(timer);
  while (inLoop) await new Promise((r) => setTimeout(r, 20));
}

module.exports = { handlers, enqueue, wake, start, stop };
