const { Pool } = require('pg');
const config = require('./config');

const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });
// An idle connection can be dropped by the server (e.g. Neon suspending). Don't crash.
pool.on('error', (e) => console.error('pg pool:', e.message));

const query = (text, params) => pool.query(text, params);

// Runs fn inside a transaction. fn gets a client; throw to roll back.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL,
  lat double precision,
  lng double precision,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS rider_locations (
  rider_id uuid PRIMARY KEY REFERENCES users(id),
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  rider_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING','PAID','REFUND_REQUIRED')),
  items jsonb NOT NULL,
  total numeric(10,2) NOT NULL,
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders(rider_id)
  WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_unassigned ON orders(created_at)
  WHERE status = 'READY' AND rider_id IS NULL;
CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type text NOT NULL,
  detail jsonb,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id, id);
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Database-level guarantees: one live offer and one winner per order.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending ON offers(order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted ON offers(order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers(rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id);
CREATE TABLE IF NOT EXISTS jobs (
  id bigserial PRIMARY KEY,
  type text NOT NULL,
  ref uuid NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(run_at);
CREATE INDEX IF NOT EXISTS jobs_ref ON jobs(ref, type);
CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
`;

async function migrate() {
  await tx(async (c) => {
    // Advisory lock: two instances starting together must not migrate at once.
    await c.query('SELECT pg_advisory_xact_lock(727272)');
    await c.query(SCHEMA);
  });
}

module.exports = { pool, query, tx, migrate };
