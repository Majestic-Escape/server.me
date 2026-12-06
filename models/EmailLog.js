// One row per mail attempt, written by utils/sendEmail.js deliver() through
// services/opsLog.js (docs/admin-logs.md): who it went to and from whom, which
// template or subject, what it was (a template mail keeps the values filled in, a
// server-built notification its text), what happened, the provider's answer and
// which API call caused it. Never a sign-in code (those keep no values at all), a
// token or an attachment's bytes.
//   status: sent (Brevo accepted it) | failed | blocked (the platform email
//           switch) | skipped (reserved test address / staging allow-list)
const mongoose = require("mongoose");
const { ttlSeconds } = require("../config/logging");

const emailLogSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    to: String,
    kind: String, // template | notification | code | admin_code
    templateId: Number,
    subject: String,
    status: { type: String, enum: ["sent", "failed", "blocked", "skipped"] },
    reason: String, // blocked: emails_off | codes_off; skipped: test_address
    provider: String, // "test" = the test seam, no mail left the process
    messageId: String,
    httpStatus: Number,
    error: String,
    attachments: Number,
    ms: Number,
    // --- what it was and which call caused it (added 2026-12-06; older rows lack them) ---
    from: String, // "Majestic Escape <notify@majesticescape.in>"
    params: mongoose.Schema.Types.Mixed, // a template mail: the values filled in (secrets hidden, bounded); never for a sign-in code
    text: String, // a server-built notification: its text (paragraphs kept, bounded)
    errorCode: String, // the provider's own code for a failure
    rid: String, // id of the API request that caused it (the request log row has the same id)
    trigger: mongoose.Schema.Types.Mixed, // { method, route, actorKind, actorId } of that request; absent for a background job
  },
  { versionKey: false, collection: "emaillogs" },
);

emailLogSchema.index({ rid: 1 }, { name: "rid", sparse: true }); // opening a record finds the rows of the same API call by this id
emailLogSchema.index({ at: 1 }, { name: "ttl", expireAfterSeconds: ttlSeconds.emails });

module.exports = mongoose.model("EmailLog", emailLogSchema);
