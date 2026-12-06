// One row per recorded API request, written by middleware/requestLog.js
// through services/opsLog.js (docs/admin-logs.md). Successful reads are
// sampled, errors / writes / slow calls are always kept (within a daily
// budget). A row holds the whole call: the path as asked (ids kept), the query
// string, the request headers that say how it arrived, the body of a write, and
// for a failure what the server answered and what threw. Every secret is hidden
// before it gets here (services/logCapture.js): a token, a password, a sign-in
// code, a card or bank number is never stored. `route` is the pattern
// ("/api/v1/guests/ban/:id"), `path` the URL as it was asked for.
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
    ua: String, // the whole user agent, up to 300 characters
    actorKind: String, // admin | user | anonymous
    actorId: String,
    code: String, // the error code of the JSON answer (AUTH_TOKEN_EXPIRED, ...) on 4xx / 5xx
    // --- the rest of the call (added 2026-12-06; older rows lack them) ---
    rid: String, // request id, also sent as the X-Request-Id header; links mail, audit and webhook rows to this call
    server: String, // which server handled it
    path: String, // the URL path as asked (ids kept, tokens / emails masked), no query string
    query: mongoose.Schema.Types.Mixed, // the query string as an object, secret parameters hidden
    host: String, // the Host header
    country: String, // Cloudflare's CF-IPCountry
    ray: String, // Cloudflare's CF-Ray
    headers: mongoose.Schema.Types.Mixed, // allow-listed request headers (never a credential)
    reqBytes: Number,
    resBytes: Number,
    body: mongoose.Schema.Types.Mixed, // the body of a write, secrets hidden, bounded
    bodyHidden: Boolean, // true on a sign-in, payment, KYC or bank route: only a short allow-list of fields is kept
    message: String, // the sentence of a failed answer
    reply: mongoose.Schema.Types.Mixed, // the JSON of a failed answer
    err: mongoose.Schema.Types.Mixed, // { name, message, stack[] } of the error behind a 5xx
  },
  { versionKey: false, collection: "apirequestlogs" },
);

apiRequestLogSchema.index({ rid: 1 }, { name: "rid", sparse: true }); // opening a record finds the rows of the same API call by this id
apiRequestLogSchema.index({ at: 1 }, { name: "ttl", expireAfterSeconds: ttlSeconds.requests });

module.exports = mongoose.model("ApiRequestLog", apiRequestLogSchema);
