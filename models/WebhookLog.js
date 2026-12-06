// One row per incoming Razorpay webhook delivery (controllers/paymentController.js
// update, through services/webhookLog.js; docs/admin-logs.md). Holds the
// signature result, the outcome, how the delivery arrived and the payload as the
// provider sent it with the payer's and host's contact details MASKED and never a
// card number, CVV or full bank account number. A delivery whose signature did not
// verify is never read as an event (its columns stay empty), but what it sent is kept.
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
    summary: mongoose.Schema.Types.Mixed, // the allow-listed summary of a verified event (feeds the searchable columns)
    error: String,
    // --- how it arrived and what it carried (added 2026-12-06; older rows lack them) ---
    ua: String,
    host: String,
    headers: mongoose.Schema.Types.Mixed, // allow-listed headers (never the signature)
    country: String,
    ray: String,
    rid: String, // the id of the API request that carried it
    payload: mongoose.Schema.Types.Mixed, // the whole payload, masked (also kept, masked, for an unverified JSON body)
    bodyPreview: String, // an unverified body that was not JSON, cleaned, 500 characters
  },
  { versionKey: false, collection: "webhooklogs" },
);

webhookLogSchema.index({ rid: 1 }, { name: "rid", sparse: true }); // opening a record finds the rows of the same API call by this id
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
