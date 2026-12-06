// API request log (docs/admin-logs.md): one cheap hook per request. Everything
// it does happens after the response is sent, and nothing it does can change
// a response: a bug here is swallowed. What is kept, and the limits that keep
// the free database tier safe, live in services/opsLog.js logRequest().
const opsLog = require("../services/opsLog");
const { isInternal } = require("../utils/rateLimit");

// The matched route pattern ("/api/v1/guests/ban/:id"), so an id in the URL is
// never stored; an unmatched URL (a bot probe) falls back to its sanitized path.
function routeOf(req) {
  const matched = req.route;
  if (matched && typeof matched.path === "string") return `${req.baseUrl || ""}${matched.path === "/" ? "" : matched.path}` || "/";
  return opsLog.normalizePath(req.originalUrl || req.url);
}

module.exports = function requestLog(req, res, next) {
  try {
    // preflights and the root health check are noise; REQUEST_LOG=off turns the log off
    if (req.method === "OPTIONS" || req.path === "/" || !opsLog.requestLogEnabled()) return next();
    const started = process.hrtime.bigint();
    // the error code of a JSON answer (AUTH_TOKEN_EXPIRED, ...): a wrapper that only reads, then calls the original
    const json = res.json;
    res.json = function (body) {
      if (this.statusCode >= 400 && body && typeof body.code === "string") this.locals.logCode = body.code;
      return json.apply(this, arguments);
    };
    res.on("finish", () => {
      try {
        const actor = req.actor;
        opsLog.logRequest({
          method: req.method,
          route: routeOf(req),
          status: res.statusCode,
          ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
          ip: req.ip,
          internal: isInternal(req.ip),
          ua: req.headers["user-agent"],
          actorKind: actor ? actor.kind : "anonymous",
          actorId: actor ? actor.id : undefined,
          code: res.locals && res.locals.logCode,
        });
      } catch {
        /* a log bug must never touch a response */
      }
    });
  } catch {
    /* same */
  }
  return next();
};
