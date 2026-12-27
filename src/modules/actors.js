// Creating users: registration, demo logins and the evaluation test hook.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');

async function createUser(client, { email, password, role, name, lat = null, lng = null, capacity = 2 }) {
  const hash = await bcrypt.hash(password, 10);
  const { rows: [u] } = await client.query(
    `INSERT INTO users (email, password_hash, role, name, lat, lng, capacity) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (email) DO NOTHING RETURNING id, role, name, email`,
    [email.toLowerCase(), hash, role, name, lat, lng, capacity]);
  return u;
}

async function seedDemo() {
  const demo = [
    { role: 'customer', lat: 12.9716, lng: 77.5946 },
    { role: 'restaurant', lat: 12.975, lng: 77.599 },
    { role: 'rider', lat: null, lng: null },
    { role: 'admin', lat: null, lng: null },
  ];
  for (const d of demo) {
    await createUser(db.pool, { ...d, email: `${d.role}@demo.test`, password: config.demoPassword, name: `Demo ${d.role}` });
  }
}

// Bulk insert for load tests. These accounts are token-only (no usable password).
async function createEvalActors(role, count, near, capacity) {
  if (!count) return [];
  const emails = [], lats = [], lngs = [];
  for (let i = 0; i < count; i++) {
    emails.push(`${role}-${crypto.randomUUID()}@eval.test`);
    // Restaurants and customers are scattered within about 500 m of "near".
    lats.push(near.lat + (Math.random() - 0.5) * 0.009);
    lngs.push(near.lng + (Math.random() - 0.5) * 0.009);
  }
  const { rows } = await db.query(
    `INSERT INTO users (email, password_hash, role, name, lat, lng, capacity)
     SELECT e, '!', $4, 'Eval ' || $4, la, ln, $5 FROM unnest($1::text[], $2::float8[], $3::float8[]) AS t(e, la, ln)
     RETURNING id, role`,
    [emails, lats, lngs, role, capacity]);
  return rows;
}

module.exports = { createUser, seedDemo, createEvalActors };
