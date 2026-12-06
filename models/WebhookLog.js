// One row per incoming Razorpay webhook delivery (controllers/paymentController.js
// update, through services/webhookLog.js; docs/admin-logs.md). Holds the
// signature result, the outcome and an ALLOW-LISTED summary of the event: never a
// customer's email, phone, UPI id or card, nor a host's bank or contact
// details. A delivery whose signature did not verify is logged without
// reading its body at all.
//   outcome: processed | duplicate | late_capture | needs_attention | refused
//          | ignored_unknown_order | ignored_event | no_match | noted | error
//          | rejected_signature | rejected_json
const mongoose = require("mongoose");
const { ttlSeconds } = require("../config/logging");

const webhookLogSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    provider: String,
    event: String,
    eventId: String, // x-razorpay-event-id: the same event delivered twice has the same id
    signature: { type: String, enum: ["valid", "invalid", "missing"] },
    outcome: String,
    httpStatus: Number,
    ms: Number,
    bodyBytes: Number,
    ip: String,
    orderId: String,
    paymentId: String,
    payoutId: String,
    amount: Number, // paise
    currency: String,
    summary: mongoose.Schema.Types.Mixed,
    error: String,
  },
  { versionKey: false, collection: "webhooklogs" },
);

webhookLogSchema.index({ at: 1 }, { name: "ttl", expireAfterSeconds: ttlSeconds.webhooks });

const WebhookLog = mongoose.model("WebhookLog", webhookLogSchema);
WebhookLog.OUTCOMES = [
  "processed",
  "duplicate",
  "late_capture",
  "needs_attention",
  "refused",
  "ignored_unknown_order",
  "ignored_event",
  "no_match",
  "missing_id",
  "noted",
  "error",
  "rejected_signature",
  "rejected_json",
];
module.exports = WebhookLog;
