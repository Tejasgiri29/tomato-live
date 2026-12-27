// AI support. The model can only learn facts by calling these tools, which read the database
// and check ownership. If the answer disagrees with the real status (or no model is set up),
// we return a rule-based answer built from the same data.
const db = require('../db');
const config = require('../config');
const orders = require('./orders');

const REASONS = {
  PAYMENT_PENDING: 'payment has not been confirmed yet',
  RESTAURANT_NOT_ACCEPTED: 'the restaurant has not accepted the order yet',
  KITCHEN_SLOW: 'the kitchen is taking longer than usual',
  NO_RIDER_AVAILABLE: 'we have not found a free rider nearby yet',
  RIDER_NOT_PICKED_UP: 'the rider has not picked up the food yet',
  RIDER_SIGNAL_LOST: "we are not receiving the rider's location right now",
  LONG_TRIP: 'the trip to you is taking longer than usual',
  ON_TIME: 'there is no delay recorded',
  NOT_APPLICABLE: 'the order is finished',
};
// Minutes a stage may take before it counts as a delay.
const LIMITS = { PAYMENT: 3, ACCEPT: 3, KITCHEN: 20, RIDER: 2, PICKUP: 10, TRIP: 30 };

function classifyDelay(order, timeline, riderOnline, now = Date.now()) {
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return 'NOT_APPLICABLE';
  const at = (type) => timeline.find((e) => e.type === type)?.at;
  const over = (type, minutes) => at(type) && now - new Date(at(type)) > minutes * 60_000;
  if (order.status === 'PLACED') {
    if (order.payment_status === 'PENDING') return over('PLACED', LIMITS.PAYMENT) ? 'PAYMENT_PENDING' : 'ON_TIME';
    return over('PAID', LIMITS.ACCEPT) ? 'RESTAURANT_NOT_ACCEPTED' : 'ON_TIME';
  }
  if (order.status === 'ACCEPTED') return over('ACCEPTED', LIMITS.KITCHEN) ? 'KITCHEN_SLOW' : 'ON_TIME';
  if (order.status === 'READY') {
    if (!order.rider_id) return over('READY', LIMITS.RIDER) ? 'NO_RIDER_AVAILABLE' : 'ON_TIME';
    if (!riderOnline) return 'RIDER_SIGNAL_LOST';
    return over('ASSIGNED', LIMITS.PICKUP) ? 'RIDER_NOT_PICKED_UP' : 'ON_TIME';
  }
  if (!riderOnline) return 'RIDER_SIGNAL_LOST';
  return over('PICKED_UP', LIMITS.TRIP) ? 'LONG_TRIP' : 'ON_TIME';
}

async function facts(user, orderId) {
  const details = await orders.getDetails(orderId);
  orders.assertCanSee(user, details.row);
  const timeline = await orders.timeline(orderId);
  const d = details.json;
  const delay = classifyDelay(d, timeline, Boolean(d.rider_location?.online));
  return { d, timeline, delay };
}

const toolRunners = {
  get_order_status: ({ d }) => ({
    order_id: d.id, status: d.status, payment_status: d.payment_status, restaurant: d.restaurant_name,
    rider_assigned: Boolean(d.rider_id), eta_minutes: d.eta_seconds == null ? null : Math.ceil(d.eta_seconds / 60),
  }),
  get_order_timeline: ({ timeline }) => timeline.filter((e) => !e.type.startsWith('OFFER')),
  get_delay_reason: ({ delay }) => ({ code: delay, explanation: REASONS[delay] }),
};
const TOOLS = Object.keys(toolRunners).map((name) => ({
  type: 'function',
  function: {
    name,
    description: {
      get_order_status: 'Current status, payment, rider assignment and ETA of the order',
      get_order_timeline: 'Timestamped history of the order',
      get_delay_reason: 'Classified reason for any delay',
    }[name],
    parameters: { type: 'object', properties: {} }, // the order is fixed by the server, not the model
  },
}));

const PHRASES = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on the way to you',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};

function ruleAnswer({ d, delay }) {
  let text = `Your order from ${d.restaurant_name} ${PHRASES[d.status]}.`;
  if (d.status === 'PLACED' && d.payment_status === 'PENDING') text = `Your order from ${d.restaurant_name} has been placed but payment is not confirmed yet.`;
  if (d.status === 'READY') text += d.rider_id ? ' A rider is assigned.' : ' A rider is not assigned yet.';
  if (!['ON_TIME', 'NOT_APPLICABLE'].includes(delay)) text += ` It is delayed because ${REASONS[delay]}.`;
  else if (delay === 'ON_TIME') text += ' There is no delay recorded.';
  if (d.eta_seconds > 0) text += ` Estimated arrival in about ${Math.ceil(d.eta_seconds / 60)} minutes.`;
  return text;
}

// Reject answers that claim a state the order has not reached.
function contradicts(answer, status) {
  const a = answer.toLowerCase();
  if (/\bdelivered\b/.test(a) && status !== 'DELIVERED') return true;
  if (/\bpicked[ -_]?up\b|on (its|the) way|out for delivery/.test(a) && !['PICKED_UP', 'DELIVERED'].includes(status)) return true;
  if (/\bcancel/.test(a) && status !== 'CANCELLED') return true;
  return false;
}

async function callModel(messages, toolChoice) {
  const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.llm.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.llm.model, messages, tools: TOOLS, tool_choice: toolChoice, temperature: 0 }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).choices[0].message;
}

async function llmAnswer(question, data) {
  const messages = [
    { role: 'system', content: 'You are Tomato food delivery support. Always call the tools first. Answer in at most 3 short sentences using ONLY tool results. Never guess a status, time or reason. If the tools do not say, say you do not know.' },
    { role: 'user', content: question },
  ];
  const used = [];
  for (let turn = 0; turn < 4; turn++) {
    const msg = await callModel(messages, turn === 0 ? 'required' : 'auto');
    if (!msg.tool_calls?.length) return used.length && msg.content ? { answer: msg.content.trim(), used } : null;
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls });
    for (const call of msg.tool_calls) {
      const run = toolRunners[call.function.name];
      if (run) used.push(call.function.name);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(run ? run(data) : { error: 'unknown tool' }) });
    }
  }
  return null;
}

async function ask(user, question, orderId) {
  if (!orderId) {
    const { rows: [latest] } = await db.query(
      'SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [user.id]);
    if (!latest) return { answer: 'You do not have any orders yet.', order_id: null, status: null, source: 'rules', tools_used: [] };
    orderId = latest.id;
  }
  const data = await facts(user, orderId);
  let result = null;
  if (config.llm.apiKey) {
    try { result = await llmAnswer(question, data); } catch (e) { console.error(e.message); }
    if (result && contradicts(result.answer, data.d.status)) result = null;
  }
  return {
    answer: result ? result.answer : ruleAnswer(data),
    order_id: orderId,
    status: data.d.status,
    delay_reason: data.delay,
    eta_seconds: data.d.eta_seconds,
    source: result ? 'llm' : 'rules',
    tools_used: result ? result.used : Object.keys(toolRunners),
  };
}

// Ops view: every open order with its classified delay reason.
async function delayReport() {
  const { rows } = await db.query(
    `SELECT o.id, o.status, o.payment_status, o.rider_id,
       (SELECT json_agg(json_build_object('type', e.type, 'at', e.at) ORDER BY e.id) FROM order_events e WHERE e.order_id = o.id) AS timeline
     FROM orders o WHERE o.status NOT IN ('DELIVERED','CANCELLED') ORDER BY o.created_at DESC LIMIT 200`);
  const locations = require('./locations');
  const list = rows.map((o) => ({
    order_id: o.id, status: o.status,
    delay_reason: classifyDelay(o, o.timeline || [], Boolean(o.rider_id && locations.get(o.rider_id)?.online)),
  }));
  const summary = {};
  for (const r of list) summary[r.delay_reason] = (summary[r.delay_reason] || 0) + 1;
  return { summary, orders: list };
}

module.exports = { ask, delayReport, classifyDelay, contradicts };
