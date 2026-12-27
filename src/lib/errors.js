// Every error the API returns has the shape { error: { code, message, details? } }
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
const forbidden = (msg = 'You are not allowed to do this') => new AppError(403, 'FORBIDDEN', msg);
const conflict = (code, msg) => new AppError(409, code, msg);

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  let status = err.status || 500;
  let code = err.code;
  let message = err.message;
  if (err.type === 'entity.parse.failed') { code = 'INVALID_JSON'; message = 'Request body is not valid JSON'; }
  else if (!(err instanceof AppError)) {
    code = status < 500 ? 'BAD_REQUEST' : 'INTERNAL';
    if (status >= 500) { console.error(err); message = 'Something went wrong'; }
  }
  res.status(status).json({ error: { code, message, ...(err.details && { details: err.details }) } });
}

module.exports = { AppError, notFound, forbidden, conflict, errorHandler };
