// Incoming-webhook log rows (docs/admin-logs.md). A row says how the delivery
// arrived (address, country, headers, size), what the provider sent and what the
// platform did with it.
//  - A delivery that verified keeps its whole payload, with the payer's and the host's
//    contact details masked and never a card number, CVV or full bank account number
//    (services/logCapture.js scrubWebhook), plus a small allow-listed summary that fills the
//    searchable columns (event, order, payment, payout, amount).
//  - A delivery that did not verify is never read as an event (the columns stay empty), but
//    what it sent is kept for the admin to look at, masked the same way, or as a cleaned
//    preview when it is not JSON: a rotated secret that rejects every real delivery must be diagnosable.
const opsLog = require("./opsLog");
const cap = require("./logCapture");
const requestContext = require("./requestContext");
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

/** What an unverified body sent, for the admin to look at: its JSON masked like a payload, or a short cleaned preview. */
function unverifiedContent(raw) {
  const text = raw.toString("utf8", 0, 200000);
  try {
    const parsed = JSON.parse(text);
    // anyone can post here: what a forged delivery sent is kept very small (a verified payload may use 9000 characters, this 1000)
    if (parsed && typeof parsed === "object") return { payload: cap.cappedJson(cap.scrubWebhook(parsed), 1000) };
  } catch {
    /* not JSON: a preview below */
  }
  return { bodyPreview: cap.scrubString(text.slice(0, 600), 500) };
}

/** Called at the top of the handler: remembers when it started and what is known before the body is read. */
function begin(req) {
  const ctx = requestContext.current();
  const country = opsLog.clean(req.headers["cf-ipcountry"], 2);
  return {
    at: new Date(),
    started: Date.now(),
    eventId: opsLog.clean(req.headers["x-razorpay-event-id"], 80),
    bodyBytes: Buffer.isBuffer(req.body) ? req.body.length : undefined,
    raw: Buffer.isBuffer(req.body) ? req.body : undefined,
    ip: req.ip,
    ua: req.headers["user-agent"],
    host: req.headers.host,
    headers: cap.headersOf(req),
    country: country && /^[A-Za-z0-9]{2}$/.test(country) ? country.toUpperCase() : undefined,
    ray: req.headers["cf-ray"],
    rid: ctx && ctx.rid,
  };
}

/** One row per delivery, when the answer is decided. Never throws, never waits. */
function record(rec, { httpStatus, outcome, signature, payload, error }) {
  try {
    const verified = signature === "valid";
    // Anyone can POST to this public URL: forged deliveries have a daily budget, real ones none.
    if (!verified && !opsLog.takeDaily("webhook-rejected", num("WEBHOOK_LOG_REJECTED_DAILY_MAX", 100))) return;
    let sent = {};
    if (verified && payload && typeof payload === "object") sent = { ...extract(payload), payload: cap.scrubWebhook(payload) };
    else if (rec.raw && rec.raw.length) sent = unverifiedContent(rec.raw); // a bad signature, or a good one on a body that is not JSON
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
      ua: opsLog.clean(rec.ua, 300),
      host: opsLog.clean(rec.host, 100),
      headers: rec.headers,
      country: rec.country,
      ray: opsLog.clean(rec.ray, 40),
      rid: opsLog.clean(rec.rid, 32),
      error: cap.cleanSecret(error, 300),
      ...sent,
    });
  } catch (err) {
    console.error("[webhook-log] could not build a row", err && (err.code || err.name || err.message));
  }
}

module.exports = { begin, record, extract };
