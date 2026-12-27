const { z } = require('zod');
const { AppError, notFound } = require('./errors');

function parse(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid request',
      r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const point = z.object({ lat, lng });

// A malformed id can never match a row, so answer 404 instead of a database error.
function id(value, what) {
  if (!z.guid().safeParse(value).success) throw notFound(what);
  return value.toLowerCase();
}

module.exports = { z, parse, lat, lng, point, id };
