// Write side of the admin logs (docs/admin-logs.md). Rules that keep the logs
// from costing money or breaking a request:
//  - a log write never throws and never waits: every failure is swallowed
//    (and reported at most once a minute), because the process exits on an
//    unhandled rejection;
//  - nothing is written while the database is not connected (the driver would
//    queue it);
//  - rows that an attacker could multiply (blocked / skipped mail, rejected
//    webhooks) have a daily budget per server; rows that cost real money or
//    prove a real event (mail sent or failed, a verified webhook) have none;
//  - strings are cleaned and bounded, so a hostile value cannot bloat or forge a row.
const net = require("net");
const mongoose = require("mongoose");
const { num } = require("../config/logging");

const pending = new Set(); // in-flight immediate writes, so flush() can await them
const reportedAt = new Map();

function noteFailure(name, err) {
  const now = Date.now();
  if (now - (reportedAt.get(name) || 0) < 60 * 1000) return;
  reportedAt.set(name, now);
  console.error(`[ops-log] ${name} write failed`, err && (err.code || err.name || err.message));
}

const { clean, finite, compact, scrub, cappedJson, multiline, cleanSecret } = require("./logCapture");
const requestContext = require("./requestContext");

// --- daily budgets (per server process, per UTC day) -------------------------
const days = new Map(); // bucket -> { day, n }
const today = () => new Date().toISOString().slice(0, 10);
/** True while the bucket still has room today; counts the take. */
function takeDaily(bucket, max) {
  if (!(max > 0)) return false;
  const day = today();
  let b = days.get(bucket);
  if (!b || b.day !== day) days.set(bucket, (b = { day, n: 0 }));
  if (b.n >= max) {
    if (b.n === max) {
      b.n += 1; // report once per day
      console.warn(`[ops-log] daily budget of ${max} rows reached for "${bucket}"; further rows are dropped until tomorrow`);
    }
    return false;
  }
  b.n += 1;
  return true;
}

/** True while today's byte budget has room for `n` more bytes; counts the take. */
function takeBytes(bucket, n, max) {
  if (!(max > 0)) return false;
  const day = today();
  let b = days.get(bucket);
  if (!b || b.day !== day) days.set(bucket, (b = { day, n: 0, warned: false }));
  if (b.n + n > max) {
    if (!b.warned) {
      b.warned = true; // report once per day
      console.warn(`[ops-log] daily budget of ${max} bytes reached for "${bucket}"; rows lose their heavy fields, then are dropped, until tomorrow`);
    }
    return false;
  }
  b.n += n;
  return true;
}

/** Immediate, non-blocking insert (mail, webhooks: low volume, and the row should survive a restart). */
function writeNow(Model, doc) {
  try {
    if (mongoose.connection.readyState !== 1) return;
    const p = Promise.resolve(Model.collection.insertOne(compact(doc)))
      .catch((err) => noteFailure(Model.modelName, err))
      .finally(() => pending.delete(p));
    pending.add(p);
  } catch (err) {
    noteFailure(Model.modelName, err);
  }
}

/** Writes what is buffered and waits for every write still in flight (tests, graceful shutdown). */
async function flush() {
  await flushRequests();
  await Promise.allSettled([...pending]);
}

// --- the call behind a row ---------------------------------------------------
/** The matched route pattern ("/api/v1/guests/ban/:id"); an unmatched URL (a bot probe) falls back to its sanitized path. */
function routeOf(req) {
  const matched = req && req.route;
  if (matched && typeof matched.path === "string") return `${req.baseUrl || ""}${matched.path === "/" ? "" : matched.path}` || "/";
  return normalizePath((req && (req.originalUrl || req.url)) || "");
}
/** Which call is being handled: its id and what it was (method, route, who made it), or undefined in a background job. */
function currentCall() {
  const ctx = requestContext.current();
  if (!ctx) return undefined;
  const req = ctx.req;
  const actor = req && req.actor;
  return {
    rid: clean(ctx.rid, 32),
    trigger: req ? compact({ method: clean(req.method, 10), route: clean(routeOf(req), 120), actorKind: actor ? clean(actor.kind, 12) : "anonymous", actorId: actor ? clean(actor.id, 40) : undefined }) : undefined,
  };
}

// --- email log ---------------------------------------------------------------
// A row says who a mail went to, from whom, what it was and what the provider answered. What a mail
// CONTAINS depends on its kind: a template mail keeps the values filled in (secrets hidden, bounded), a
// server-built notification keeps its text, a sign-in code mail keeps nothing at all.
function logEmail(row) {
  try {
    if (row.status === "blocked" || row.status === "skipped") {
      if (!takeDaily("email-not-sent", num("EMAIL_LOG_NOT_SENT_DAILY_MAX", 1500))) return;
    }
    writeNow(require("../models/EmailLog"), {
      at: new Date(),
      to: clean(String(row.to || "").toLowerCase(), 254) || "",
      kind: clean(row.kind, 20),
      templateId: finite(row.templateId),
      subject: clean(row.subject, 150),
      status: row.status,
      reason: clean(row.reason, 40),
      provider: clean(row.provider, 20),
      messageId: clean(row.messageId, 200),
      httpStatus: finite(row.httpStatus),
      error: cleanSecret(row.error, 300),
      attachments: finite(row.attachments) || undefined,
      ms: finite(row.ms),
      from: clean(row.from, 200),
      params: row.kind === "template" && row.params && typeof row.params === "object" ? cappedJson(scrub(row.params, { maxKeys: 40, maxString: 200 }), 2000) : undefined,
      text: row.kind === "notification" ? multiline(row.text, 2000) : undefined,
      errorCode: clean(row.errorCode, 60),
      ...(currentCall() || {}),
    });
  } catch (err) {
    noteFailure("EmailLog", err);
  }
}

// --- API request log ---------------------------------------------------------
// The highest-volume log, so the strictest limits (all env-tunable):
//  - successful reads are sampled (REQUEST_LOG_SAMPLE, default 10%);
//  - three daily budgets per server (REQUEST_LOG_DAILY_MAX, default 4000, split
//    40/40/20) so a flood of one kind cannot use up the room for the others:
//      critical: 5xx and slow requests; normal: other 4xx and writes; low: 404, 429 and sampled reads;
//  - everything but a server error is rationed per client address per minute
//    (REQUEST_LOG_PER_IP_PER_MINUTE, default 10), so one noisy client cannot fill a budget;
//  - a row carries the whole call (path, query, headers, body, answer, error: services/logCapture.js
//    decides what may be kept), built only after the gates above let the row through; the rows of a day
//    may not exceed REQUEST_LOG_DAILY_BYTES (default 5 MB per server): when the room runs short the
//    heavy fields (body, answer, error, headers) go first, then the row;
//  - rows wait in a bounded buffer and are written in ONE insertMany per
//    flush (every REQUEST_LOG_FLUSH_MS, default 5 s, or at 100 rows): a request never waits for the database.
// A budget of 0 records none of that kind. REQUEST_LOG=off turns the log off.
const BUFFER_MAX = 500;
const SHARE = { critical: 0.4, normal: 0.4, low: 0.2 };
let cfgCache = null;
function cfg() {
  const now = Date.now();
  if (cfgCache && now - cfgCache.at < 5000) return cfgCache.v;
  const v = {
    on: String(process.env.REQUEST_LOG || "on").trim().toLowerCase() !== "off",
    sample: Math.min(1, num("REQUEST_LOG_SAMPLE", 0.1)),
    slowMs: num("REQUEST_LOG_SLOW_MS", 1000),
    daily: num("REQUEST_LOG_DAILY_MAX", 4000),
    perIp: num("REQUEST_LOG_PER_IP_PER_MINUTE", 10),
    dailyBytes: num("REQUEST_LOG_DAILY_BYTES", 5000000),
    flushMs: Math.max(50, num("REQUEST_LOG_FLUSH_MS", 5000)),
  };
  cfgCache = { at: now, v };
  return v;
}
const requestLogEnabled = () => cfg().on;
/** For the admin screen: is the request log on, and what share of successful reads it keeps. */
const requestLogSettings = () => ({ enabled: cfg().on, sample: cfg().sample });

/** The /64 of an IPv6 address, an IPv4-mapped one unwrapped; IPv4 as is. */
function maskIp(ip) {
  if (!ip) return undefined;
  let v = String(ip).trim();
  if (v.toLowerCase().startsWith("::ffff:") && net.isIPv4(v.slice(7))) v = v.slice(7);
  if (!net.isIPv6(v)) return clean(v, 45);
  const [head, tail] = v.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = v.includes("::") ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  return `${groups.slice(0, 4).map((g) => g.toLowerCase()).join(":")}::/64`;
}

/** A URL path with no query string and no value that identifies a person or acts as a secret. */
function normalizePath(url) {
  const path = String(url || "").split("?")[0];
  const out = clean(
    path
      .split("/")
      .map((seg) => {
        if (/^[0-9a-f]{24}$/i.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ":id";
        if (seg.includes("@")) return ":email";
        if (/^\d{4,}$/.test(seg)) return ":n";
        if (/^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{20,}$/.test(seg)) return ":token";
        if (seg.length > 32) return ":long"; // a JWT (it has dots), a long token, anything that is not a short word
        return seg;
      })
      .join("/"),
    120,
  );
  return out || "/";
}

function bucketOf({ method, status, ms }, c) {
  if (status >= 500 || ms >= c.slowMs) return "critical";
  if (status === 404 || status === 429) return "low";
  if (status >= 400) return "normal";
  if (method !== "GET" && method !== "HEAD") return "normal"; // a write that worked
  return "sampled"; // a read that worked
}

const ipMinute = { minute: 0, counts: new Map() };
function takeIp(ip, max) {
  if (!(max > 0)) return false;
  const minute = Math.floor(Date.now() / 60000);
  if (ipMinute.minute !== minute) {
    ipMinute.minute = minute;
    ipMinute.counts.clear();
  }
  const n = ipMinute.counts.get(ip) || 0;
  if (n >= max) return false;
  if (n === 0 && ipMinute.counts.size >= 5000) return false; // an address flood must not grow this table
  ipMinute.counts.set(ip, n + 1);
  return true;
}

let buffer = [];
let timer = null;
function enqueueRequest(row) {
  if (buffer.length >= BUFFER_MAX) return; // bounded: the oldest rows are the ones already waiting
  buffer.push(row);
  if (buffer.length >= 100) {
    setImmediate(flushRequests);
    return;
  }
  if (!timer) {
    timer = setTimeout(flushRequests, cfg().flushMs);
    timer.unref();
  }
}

async function flushRequests() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (!buffer.length) return;
  const batch = buffer;
  buffer = [];
  if (mongoose.connection.readyState !== 1) return; // not connected: the batch is dropped, never queued by the driver
  try {
    await require("../models/ApiRequestLog").collection.insertMany(batch, { ordered: false });
  } catch (err) {
    noteFailure("ApiRequestLog", err); // dropped, not retried: a retry loop is how a log becomes an outage
  }
}

// the fields that make a row large: they are dropped, in this order, when the day's byte budget runs short
const HEAVY = ["body", "reply", "err", "headers", "query"];
const rowBytes = (row) => Buffer.byteLength(JSON.stringify(row));

/** What the lazy `detail()` of a kept row may add: each value bounded again here, so this is the one place that sets the limits. */
function detailFields(d) {
  if (!d || typeof d !== "object") return {};
  const err = d.err && typeof d.err === "object" ? { name: clean(d.err.name, 60), message: cleanSecret(d.err.message, 300), stack: Array.isArray(d.err.stack) ? d.err.stack.slice(0, 7).map((l) => clean(l, 160)).filter(Boolean) : undefined } : undefined;
  return {
    rid: clean(d.rid, 32),
    server: clean(d.server, 40),
    path: clean(d.path, 300),
    query: d.query && typeof d.query === "object" ? d.query : undefined,
    host: clean(d.host, 100),
    country: clean(d.country, 2),
    ray: clean(d.ray, 40),
    headers: d.headers && typeof d.headers === "object" ? d.headers : undefined,
    reqBytes: finite(d.reqBytes),
    resBytes: finite(d.resBytes),
    body: d.body && typeof d.body === "object" ? d.body : undefined,
    bodyHidden: d.bodyHidden ? true : undefined,
    message: cleanSecret(d.message, 300),
    reply: d.reply && typeof d.reply === "object" ? d.reply : undefined,
    err,
  };
}

/** One finished request (see the block comment above for what is kept). Never throws. */
function logRequest(info) {
  try {
    const c = cfg();
    if (!c.on) return;
    let bucket = bucketOf(info, c);
    if (bucket === "sampled") {
      if (!(Math.random() < c.sample)) return;
      bucket = "low";
    }
    if (bucket !== "critical" && !takeIp(info.ip, c.perIp)) return;
    if (!takeDaily(`requests-${bucket}`, Math.floor(c.daily * SHARE[bucket]))) return;
    let extra = {};
    if (typeof info.detail === "function") {
      try {
        extra = detailFields(info.detail());
      } catch (err) {
        noteFailure("ApiRequestLog detail", err); // the row is still written, without its detail
      }
    }
    const row = compact({
      at: new Date(),
      method: clean(info.method, 10),
      route: clean(info.route, 120),
      status: finite(info.status),
      ms: finite(info.ms),
      ip: maskIp(info.ip),
      internal: !!info.internal,
      ua: clean(info.ua, 300),
      actorKind: clean(info.actorKind, 12),
      actorId: clean(info.actorId, 40),
      code: clean(info.code, 60),
      ...extra,
    });
    let size = rowBytes(row);
    for (const field of ["", ...HEAVY]) {
      if (field) {
        if (row[field] === undefined) continue;
        delete row[field];
        size = rowBytes(row);
      }
      if (takeBytes("requests-bytes", size, c.dailyBytes)) return enqueueRequest(row);
    }
  } catch (err) {
    noteFailure("ApiRequestLog", err);
  }
}

// --- indexes -----------------------------------------------------------------
// The TTL index on `at` is what keeps each log from filling the database, and
// the API starts with autoIndex off, so it is created here on boot. These are
// new, small collections (and adminauditlogs is tiny), so unlike the booking
// indexes this is safe on a live database. A lifetime changed through
// REQUEST_LOG_TTL_DAYS / EMAIL_LOG_TTL_DAYS / WEBHOOK_LOG_TTL_DAYS conflicts with the
// existing index and is applied to it in place (collMod). Never throws:
// returns the failures (empty = all good).
async function ensureIndexes() {
  const { ttlSeconds } = require("../config/logging");
  const targets = [
    [require("../models/EmailLog"), ttlSeconds.emails],
    [require("../models/ApiRequestLog"), ttlSeconds.requests],
    [require("../models/WebhookLog"), ttlSeconds.webhooks],
    [require("../models/AdminAuditLog"), null], // the audit trail never expires; this adds the indexes its viewer sorts and filters by
  ];
  const failures = [];
  for (const [Model, seconds] of targets) {
    const name = Model.collection.collectionName;
    try {
      try {
        await Model.createIndexes();
      } catch (err) {
        if (seconds && err && (err.code === 85 || err.code === 86)) {
          await mongoose.connection.db.command({ collMod: name, index: { name: "ttl", expireAfterSeconds: seconds } });
        } else {
          throw err;
        }
      }
    } catch (err) {
      failures.push(`${name}: ${err && (err.message || err.code || err.name)}`);
    }
  }
  if (failures.length) console.error("[startup] log indexes not created (the logs would never expire):", failures.join("; "));
  return failures;
}

function __resetConfig() {
  cfgCache = null;
}
function __resetBudgets() {
  days.clear();
  reportedAt.clear();
  ipMinute.counts.clear();
  buffer = [];
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

module.exports = {
  BUFFER_MAX,
  clean,
  finite,
  compact,
  takeDaily,
  takeBytes,
  writeNow,
  flush,
  logEmail,
  logRequest,
  requestLogEnabled,
  requestLogSettings,
  ensureIndexes,
  maskIp,
  normalizePath,
  routeOf,
  currentCall,
  __resetConfig,
  __resetBudgets,
};
