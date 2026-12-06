// API request log (docs/admin-logs.md): one cheap hook per request. Everything
// it does happens after the response is sent, and nothing it does can change
// a response: a bug here is swallowed. What is kept, and the limits that keep
// the free database tier safe, live in services/opsLog.js logRequest(); what a
// row may hold (and never holds) is services/logCapture.js.
//
// A request that is logged gets an id, sent back as the X-Request-Id header and
// kept in the row, so an admin can find the row for a call a user complained
// about. The rest of the request runs inside services/requestContext.js, so the
// mail sender and the audit trail can say which call caused them.
const crypto = require("crypto");
const os = require("os");
const opsLog = require("../services/opsLog");
const cap = require("../services/logCapture");
const requestContext = require("../services/requestContext");
const { isInternal } = require("../utils/rateLimit");

const SERVER = cap.clean(process.env.SERVER_NAME || os.hostname(), 40);

const routeOf = opsLog.routeOf; // the matched route pattern, so an id in the URL is never what the route column shows

// the sentence of a JSON error answer
function messageOf(body) {
  if (!body || typeof body !== "object") return undefined;
  if (typeof body.message === "string") return body.message;
  if (typeof body.error === "string") return body.error;
  const first = Array.isArray(body.errors) ? body.errors[0] : undefined;
  return first && typeof first.message === "string" ? first.message : first && typeof first === "string" ? first : undefined;
}

// What threw: its name, its message and the top of its stack with this server's folder removed.
function errorInfo(err) {
  if (!err || typeof err !== "object") return undefined;
  const root = process.cwd().replace(/\\/g, "/");
  const lines = String(err.stack || "")
    .split("\n")
    .slice(1, 8)
    .map((l) => cap.clean(l.replace(/\\/g, "/").split(root).join("."), 160))
    .filter(Boolean);
  return { name: cap.clean(err.name, 60), message: cap.clean(err.message, 300), stack: lines };
}

module.exports = function requestLog(req, res, next) {
  let store;
  try {
    // preflights and the root health check are noise
    if (req.method !== "OPTIONS" && req.path !== "/" && !opsLog.requestLogEnabled()) {
      // REQUEST_LOG=off: no row and no id, but the audit trail and the mail log can still say which call it was
      store = { req };
    } else if (req.method !== "OPTIONS" && req.path !== "/") {
      const started = process.hrtime.bigint();
      const rid = crypto.randomBytes(8).toString("hex");
      store = { rid, req };
      res.setHeader("X-Request-Id", rid);
      // the JSON answer of a failed call (its error code and message): a wrapper that only reads, then calls the original
      const json = res.json;
      res.json = function (body) {
        if (this.statusCode >= 400 && body && typeof body === "object") {
          this.locals.logReply = body; // a reference only: it is cleaned and bounded if the row is kept
          if (typeof body.code === "string") this.locals.logCode = body.code;
        }
        return json.apply(this, arguments);
      };
      res.on("finish", () => {
        try {
          const actor = req.actor;
          const status = res.statusCode;
          const route = routeOf(req);
          opsLog.logRequest({
            method: req.method,
            route,
            status,
            ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
            ip: req.ip,
            internal: isInternal(req.ip),
            ua: req.headers["user-agent"],
            actorKind: actor ? actor.kind : "anonymous",
            actorId: actor ? actor.id : undefined,
            code: res.locals && res.locals.logCode,
            // built only for a row that is kept (sampling, budgets), never for the rest of the traffic
            detail: () => {
              const write = req.method !== "GET" && req.method !== "HEAD";
              const sent = write ? cap.scrubBody(req.body, route) : undefined;
              const reply = res.locals && res.locals.logReply;
              const country = cap.clean(req.headers["cf-ipcountry"], 2);
              return {
                rid,
                server: SERVER,
                path: cap.realPath(req.originalUrl || req.url),
                query: cap.scrubQuery(req.query),
                host: req.headers.host,
                country: country && /^[A-Za-z0-9]{2}$/.test(country) ? country.toUpperCase() : undefined,
                ray: req.headers["cf-ray"],
                headers: cap.headersOf(req),
                reqBytes: req.headers["content-length"],
                resBytes: res.getHeader("content-length"),
                body: sent && sent.body,
                bodyHidden: sent && sent.hidden ? true : undefined,
                message: status >= 400 ? messageOf(reply) : undefined,
                reply: status >= 400 && reply ? cap.cappedJson(cap.scrub(reply, { maxString: 200, hideCode: false }), 800) : undefined,
                err: status >= 500 ? errorInfo(res.locals && res.locals.logError) : undefined,
              };
            },
          });
        } catch {
          /* a log bug must never touch a response */
        }
      });
    }
  } catch {
    store = undefined; // same
  }
  return store ? requestContext.run(store, next) : next();
};
