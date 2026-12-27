const { AppError } = require('./errors');

// Fixed-window limiter kept in memory (enough for a single instance).
function rateLimit({ max, windowMs, key = (req) => req.ip }) {
  let hits = new Map();
  setInterval(() => { hits = new Map(); }, windowMs).unref();
  return (req, res, next) => {
    const k = key(req);
    const n = (hits.get(k) || 0) + 1;
    hits.set(k, n);
    if (n > max) {
      res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests, slow down');
    }
    next();
  };
}

module.exports = { rateLimit };
