const express = require('express');
const swaggerUi = require('swagger-ui-express');
const spec = require('./docs/openapi');
const routes = require('./routes');
const payments = require('./modules/payments');
const { errorHandler, notFound } = require('./lib/errors');

const app = express();
app.set('trust proxy', 1); // behind Render's proxy
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-Signature');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Registered BEFORE express.json(): the signature covers the exact bytes received.
app.post('/api/payments/webhook', express.raw({ type: () => true, limit: '100kb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  res.json(await payments.handle(req.get('X-Signature'), raw));
});

app.use(express.json({ limit: '100kb' }));
app.get('/', (req, res) => res.json({ name: 'Tomato Live API', docs: '/docs', health: '/health' }));
app.get('/health', (req, res) => res.json({ ok: true })); // no database call, safe to ping often
app.get('/openapi.json', (req, res) => res.json(spec));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec));
app.use('/api', routes);
app.use(() => { throw notFound('Route'); });
app.use(errorHandler);

module.exports = app;
