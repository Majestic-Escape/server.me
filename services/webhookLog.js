// Incoming-webhook log rows (docs/admin-logs.md). A Razorpay entity carries the
// customer's email, phone, UPI id and card and, for payouts, the host's bank
// account and contact: so the summary is built from an ALLOW-LIST of scalar
// fields per entity type, never by copying the body and removing what is known
// to be sensitive. An unverified delivery is logged without reading its body.
const opsLog = require("./opsLog");
const { num } = require("../config/logging");

const FIELDS = {
  payment: ["id", "order_id", "amount", "currency", "status", "method", "captured", "fee", "tax", "amount_refunded", "refund_status", "error_code", "error_description", "error_source", "error_step", "error_reason", "created_at"],
  order: ["id", "amount", "amount_paid", "amount_due", "currency", "receipt", "status", "attempts", "created_at"],
  payout: ["id", "amount", "currency", "fees", "tax", "status", "utr", "mode", "purpose", "reference_id", "failure_reason", "created_at"],
  refund: ["id", "payment_id", "amount", "currency", "status", "created_at"],
};
const FALLBACK = ["id", "amount", "currency", "status", "created_at"]; // an entity type this code does not know

function pick(entity, fields) {
  const out = {};
  if (!entity || typeof entity !== "object") return out;
  for (const k of fields) {
    const v = entity[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") {
      const s = opsLog.clean(v, 200);
      if (s !== undefined) out[k] = s;
    }
  }
  return out;
}

/** event, the ids worth searching by, the amount and the allow-listed summary of a VERIFIED payload. */
function extract(payload) {
  const body = payload && typeof payload.payload === "object" && payload.payload ? payload.payload : {};
  const summary = {};
  for (const type of Object.keys(body).slice(0, 4)) {
    const entity = body[type] && body[type].entity;
    if (entity && typeof entity === "object") summary[opsLog.clean(type, 20)] = pick(entity, FIELDS[type] || FALLBACK);
  }
  const payment = summary.payment || {};
  const order = summary.order || {};
  const payout = summary.payout || {};
  const main = payment.id ? payment : payout.id ? payout : order;
  return {
    event: opsLog.clean(payload && payload.event, 60),
    orderId: payment.order_id || order.id,
    paymentId: payment.id,
    payoutId: payout.id,
    amount: main.amount,
    currency: main.currency,
    summary: Object.keys(summary).length ? summary : undefined,
  };
}

/** Called at the top of the handler: remembers when it started and what is known before the body is read. */
function begin(req) {
  return {
    at: new Date(),
    started: Date.now(),
    eventId: opsLog.clean(req.headers["x-razorpay-event-id"], 80),
    bodyBytes: Buffer.isBuffer(req.body) ? req.body.length : undefined,
    ip: req.ip,
  };
}

/** One row per delivery, when the answer is decided. Never throws, never waits. */
function record(rec, { httpStatus, outcome, signature, payload, error }) {
  try {
    const verified = signature === "valid";
    // Anyone can POST to this public URL: forged deliveries have a daily budget, real ones none.
    if (!verified && !opsLog.takeDaily("webhook-rejected", num("WEBHOOK_LOG_REJECTED_DAILY_MAX", 300))) return;
    opsLog.writeNow(require("../models/WebhookLog"), {
      at: rec.at,
      provider: "razorpay",
      eventId: rec.eventId,
      signature,
      outcome,
      httpStatus,
      ms: Date.now() - rec.started,
      bodyBytes: rec.bodyBytes,
      ip: opsLog.maskIp(rec.ip),
      error: opsLog.clean(error, 300),
      ...(verified && payload && typeof payload === "object" ? extract(payload) : {}),
    });
  } catch (err) {
    console.error("[webhook-log] could not build a row", err && (err.code || err.name || err.message));
  }
}

module.exports = { begin, record, extract };
