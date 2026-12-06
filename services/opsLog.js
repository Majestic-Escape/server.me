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

// C0/C1 controls, and the Unicode line/paragraph separators (built from code points: a raw U+2028 in source breaks a regex literal)
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;
const SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028, 0x2029)}]+`, "g");

/** A bounded one-line string without control characters; undefined when empty. */
function clean(value, max) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).replace(CONTROL_CHARS, " ").replace(SEPARATORS, " ").replace(/ {2,}/g, " ").trim();
  return text ? text.slice(0, max) : undefined;
}

const finite = (n) => (Number.isFinite(Number(n)) && n !== null && n !== "" ? Number(n) : undefined);

/** Drops undefined keys: the driver would store them as null. */
function compact(doc) {
  const out = {};
  for (const [k, v] of Object.entries(doc)) if (v !== undefined) out[k] = v;
  return out;
}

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

/** Waits for every write that is still in flight (tests, graceful shutdown). */
async function flush() {
  await Promise.allSettled([...pending]);
}

// --- email log ---------------------------------------------------------------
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
      error: clean(row.error, 300),
      attachments: finite(row.attachments) || undefined,
      ms: finite(row.ms),
    });
  } catch (err) {
    noteFailure("EmailLog", err);
  }
}

function __resetBudgets() {
  days.clear();
  reportedAt.clear();
}

module.exports = { clean, finite, compact, takeDaily, writeNow, flush, logEmail, __resetBudgets };
