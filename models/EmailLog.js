// One row per mail attempt, written by utils/sendEmail.js deliver() through
// services/opsLog.js (docs/admin-logs.md). Never holds the mail's text, its
// params, an attachment or a sign-in code: who it went to, which template or
// subject, what happened and the provider's answer.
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
  },
  { versionKey: false, collection: "emaillogs" },
);

emailLogSchema.index({ at: 1 }, { name: "ttl", expireAfterSeconds: ttlSeconds.emails });

module.exports = mongoose.model("EmailLog", emailLogSchema);
