require('dotenv').config({ quiet: true });

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name} (see .env.example)`);
  return v;
}

module.exports = {
  port: num(process.env.PORT, 3000),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  webhookSecret: required('PAYMENT_WEBHOOK_SECRET'),
  enableEval: process.env.ENABLE_EVAL === 'true',
  demoPassword: process.env.DEMO_PASSWORD || 'Demo@1234',
  offerTimeoutSec: num(process.env.OFFER_TIMEOUT_SEC, 30),
  radiusKm: num(process.env.DISPATCH_RADIUS_KM, 5),
  offlineSec: num(process.env.RIDER_OFFLINE_SEC, 60),
  llm: {
    apiKey: process.env.LLM_API_KEY || '',
    baseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
    model: process.env.LLM_MODEL || 'openai/gpt-oss-20b',
  },
};
