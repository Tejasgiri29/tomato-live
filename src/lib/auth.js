const jwt = require('jsonwebtoken');
const config = require('../config');
const { AppError, forbidden } = require('./errors');

const sign = (user) => jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });

// auth('rider','admin') allows only those roles. auth() allows any logged-in user.
const auth = (...roles) => (req, res, next) => {
  const header = req.headers.authorization || '';
  // EventSource cannot send headers, so the tracking stream also accepts ?token=
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.query.token;
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Missing bearer token');
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: payload.sub, role: payload.role };
  } catch {
    throw new AppError(401, 'UNAUTHENTICATED', 'Invalid or expired token');
  }
  if (roles.length && !roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  next();
};

module.exports = { sign, auth };
