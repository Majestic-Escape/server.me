// One row per recorded API request, written by middleware/requestLog.js
// through services/opsLog.js (docs/admin-logs.md). Successful reads are
// sampled, errors / writes / slow calls are always kept (within a daily
// budget). Never holds a body, a query string, a header or a token, and the
// route is the pattern ("/api/v1/guests/ban/:id"), not the URL.
const mongoose = require("mongoose");
const { ttlSeconds } = require("../config/logging");

const apiRequestLogSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    method: String,
    route: String,
    status: Number,
    ms: Number,
    ip: String, // IPv6 reduced to its /64
    internal: Boolean, // the site's server, the chat servers, cron, health checks (private or loopback address)
    ua: String,
    actorKind: String, // admin | user | anonymous
    actorId: String,
    code: String, // the error code of the JSON answer (AUTH_TOKEN_EXPIRED, ...) on 4xx / 5xx
  },
  { versionKey: false, collection: "apirequestlogs" },
);

apiRequestLogSchema.index({ at: 1 }, { name: "ttl", expireAfterSeconds: ttlSeconds.requests });

module.exports = mongoose.model("ApiRequestLog", apiRequestLogSchema);
