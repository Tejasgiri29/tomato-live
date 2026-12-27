// Rider location store.
// Pings update an in-memory grid index (like Redis GEO cells): no database work per ping.
// Changed positions are written to Postgres in one bulk upsert every few seconds.
const db = require('../db');
const config = require('../config');
const bus = require('../lib/bus');
const { distanceKm } = require('../lib/geo');

const CELL = 0.01; // degrees, about 1.1 km
const riders = new Map(); // riderId -> { lat, lng, at, cell }
const cells = new Map(); // "x:y" -> Set of riderIds
const dirty = new Set();
let flushTimer = null;

const cellKey = (x, y) => `${x}:${y}`;
const isFresh = (r, now = Date.now()) => now - r.at < config.offlineSec * 1000;

function put(riderId, lat, lng, at) {
  const cell = cellKey(Math.floor(lat / CELL), Math.floor(lng / CELL));
  const old = riders.get(riderId);
  if (old && old.cell !== cell) cells.get(old.cell)?.delete(riderId);
  if (!cells.has(cell)) cells.set(cell, new Set());
  cells.get(cell).add(riderId);
  riders.set(riderId, { lat, lng, at, cell });
  return !old || !isFresh(old, at); // true when the rider just came online
}

function ping(riderId, lat, lng) {
  const cameOnline = put(riderId, lat, lng, Date.now());
  dirty.add(riderId);
  if (!flushTimer) flushTimer = setTimeout(flush, 5000);
  bus.emit(`rider:${riderId}`, { lat, lng });
  if (cameOnline) bus.emit('rider-online');
}

async function flush() {
  clearTimeout(flushTimer);
  flushTimer = null;
  const ids = [...dirty].filter((id) => riders.has(id));
  dirty.clear();
  if (!ids.length) return;
  const rows = ids.map((id) => riders.get(id));
  try {
    await db.query(
      `INSERT INTO rider_locations (rider_id, lat, lng, updated_at)
       SELECT t.id, t.lat, t.lng, to_timestamp(t.at / 1000.0)
         FROM unnest($1::uuid[], $2::float8[], $3::float8[], $4::float8[]) AS t(id, lat, lng, at)
        WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = t.id)
       ON CONFLICT (rider_id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, updated_at = EXCLUDED.updated_at`,
      [ids, rows.map((r) => r.lat), rows.map((r) => r.lng), rows.map((r) => r.at)]);
  } catch (e) {
    console.error('location flush:', e.message);
  }
}

// Rebuild the index after a restart.
async function load() {
  const { rows } = await db.query(
    `SELECT rider_id, lat, lng, extract(epoch FROM updated_at) * 1000 AS at FROM rider_locations
      WHERE updated_at > now() - make_interval(secs => $1)`, [config.offlineSec]);
  for (const r of rows) put(r.rider_id, r.lat, r.lng, Number(r.at));
}

function get(riderId) {
  const r = riders.get(riderId);
  return r ? { lat: r.lat, lng: r.lng, online: isFresh(r), updated_at: new Date(r.at).toISOString() } : null;
}

// Online riders within radius, nearest first. Looks only at grid cells that overlap the circle.
function nearby(center, radiusKm) {
  const dLat = radiusKm / 111;
  const dLng = radiusKm / (111 * Math.max(Math.cos((center.lat * Math.PI) / 180), 0.1));
  const found = [];
  const now = Date.now();
  for (let x = Math.floor((center.lat - dLat) / CELL); x <= Math.floor((center.lat + dLat) / CELL); x++) {
    for (let y = Math.floor((center.lng - dLng) / CELL); y <= Math.floor((center.lng + dLng) / CELL); y++) {
      for (const riderId of cells.get(cellKey(x, y)) || []) {
        const r = riders.get(riderId);
        if (!isFresh(r, now)) continue;
        const km = distanceKm(center, r);
        if (km <= radiusKm) found.push({ riderId, km });
      }
    }
  }
  return found.sort((a, b) => a.km - b.km);
}

module.exports = { ping, flush, load, get, nearby };
