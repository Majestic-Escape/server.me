// Read side of the admin logs (docs/admin-logs.md): API requests, incoming
// webhooks, emails and the audit trail, behind GET /admin/logs/* (admin only).
//
// Every filter value must be ONE plain string from a closed set, a number or a
// date: `?status[$ne]=1` and `?q=a&q=b` arrive as objects and arrays and are
// refused with 400 INVALID_FILTER, never passed on. A search text is escaped
// into a literal (utils/listQuery.js searchRegex), so it cannot become a
// pattern. Sorts are an allow-list; paging, sorting and the response block are
// the shared list contract.
const mongoose = require("mongoose");
const ApiRequestLog = require("../models/ApiRequestLog");
const WebhookLog = require("../models/WebhookLog");
const EmailLog = require("../models/EmailLog");
const AdminAuditLog = require("../models/AdminAuditLog");
const Admin = require("../models/Admin");
const User = require("../models/User");
const { parseListQuery, listMeta, searchRegex } = require("../utils/listQuery");
const { ttlSeconds, DAY_SECONDS } = require("../config/logging");
const opsLog = require("./opsLog");
const { isObjectId } = require("../middleware/validateObjectId");

class FilterError extends Error {
  constructor(name) {
    super(`Unknown or invalid ${name}`);
    this.name = "FilterError";
    this.code = "INVALID_FILTER";
  }
}

// --- filter parsing --------------------------------------------------------
function value(q, name) {
  const v = q[name];
  if (v === undefined || v === "") return undefined;
  if (typeof v !== "string") throw new FilterError(name);
  return v;
}
function oneOf(q, name, allowed) {
  const v = value(q, name);
  if (v !== undefined && !allowed.includes(v)) throw new FilterError(name);
  return v;
}
function text(q, name) {
  const v = value(q, name);
  const t = v === undefined ? "" : v.trim().slice(0, 100);
  return t || undefined;
}
function when(q, name) {
  const v = value(q, name);
  if (v === undefined) return undefined;
  const t = Date.parse(v);
  if (!/^\d{4}-\d{2}-\d{2}/.test(v) || !Number.isFinite(t)) throw new FilterError(name);
  return new Date(t);
}
function timeRange(q) {
  const from = when(q, "from");
  const to = when(q, "to");
  if (!from && !to) return undefined;
  return { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
}
function statusFilter(v) {
  if (/^[2-5]xx$/.test(v)) {
    const base = Number(v[0]) * 100;
    return { $gte: base, $lt: base + 100 };
  }
  if (/^[1-5]\d\d$/.test(v)) return Number(v);
  throw new FilterError("status");
}

function requestFilter(q) {
  const f = {};
  const status = value(q, "status");
  if (status !== undefined) f.status = statusFilter(status);
  const method = oneOf(q, "method", ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
  if (method) f.method = method;
  const actor = oneOf(q, "actor", ["admin", "user", "anonymous"]);
  if (actor) f.actorKind = actor;
  const traffic = oneOf(q, "traffic", ["public", "internal"]);
  if (traffic) f.internal = traffic === "internal";
  const minMs = value(q, "minMs");
  if (minMs !== undefined) {
    if (!/^\d{1,7}$/.test(minMs)) throw new FilterError("minMs");
    f.ms = { $gte: Number(minMs) };
  }
  const at = timeRange(q);
  if (at) f.at = at;
  const search = text(q, "q");
  if (search) {
    const rx = searchRegex(search);
    f.$or = [{ route: rx }, { ip: rx }, { code: rx }, { actorId: rx }];
  }
  return f;
}

function webhookFilter(q) {
  const f = {};
  const outcome = oneOf(q, "outcome", WebhookLog.OUTCOMES);
  if (outcome) f.outcome = outcome;
  const signature = oneOf(q, "signature", ["valid", "invalid", "missing"]);
  if (signature) f.signature = signature;
  const event = value(q, "event");
  if (event !== undefined) {
    if (!/^[a-z_.]{1,60}$/.test(event)) throw new FilterError("event");
    f.event = event;
  }
  const at = timeRange(q);
  if (at) f.at = at;
  const search = text(q, "q");
  if (search) {
    const rx = searchRegex(search);
    f.$or = [{ orderId: rx }, { paymentId: rx }, { payoutId: rx }, { eventId: rx }];
  }
  return f;
}

function emailFilter(q) {
  const f = {};
  const status = oneOf(q, "status", ["sent", "failed", "blocked", "skipped"]);
  if (status) f.status = status;
  const kind = oneOf(q, "kind", ["template", "notification", "code", "admin_code"]);
  if (kind) f.kind = kind;
  const at = timeRange(q);
  if (at) f.at = at;
  const search = text(q, "q");
  if (search) {
    const rx = searchRegex(search);
    f.$or = [{ to: rx }, { subject: rx }, { messageId: rx }, { error: rx }];
  }
  return f;
}

function auditFilter(q) {
  const f = {};
  const action = oneOf(q, "action", AdminAuditLog.ACTIONS);
  if (action) f.action = action;
  const actorKind = oneOf(q, "actorKind", ["admin", "host", "system"]);
  if (actorKind) f.actorKind = actorKind;
  const at = timeRange(q);
  if (at) f.createdAt = at;
  const search = text(q, "q");
  if (search) {
    if (isObjectId(search)) {
      const id = new mongoose.Types.ObjectId(search);
      f.$or = [{ actorId: id }, { targetId: id }];
    } else {
      const rx = searchRegex(search);
      f.$or = [{ targetKey: rx }, { targetType: rx }];
    }
  }
  return f;
}

// --- listing -----------------------------------------------------------------
async function runList(Model, query, { filter, sortable, projection, shape }) {
  const page = parseListQuery(query, { sortable, defaultSort: "-at", maxLimit: 100, defaultLimit: 20 });
  // In the shared contract ?limit=0 means "every row" (the analytics charts use it). A log viewer never returns everything
  // (the audit trail never expires, the others hold tens of thousands of rows): 0, a negative or a non-number is a page of 20.
  const limit = page.limit > 0 ? page.limit : 20;
  const skip = (page.page - 1) * limit;
  const [total, rows] = await Promise.all([
    Model.countDocuments(filter),
    Model.find(filter, projection).sort(page.sort).skip(skip).limit(limit).lean(),
  ]);
  return { success: true, data: shape ? await shape(rows) : rows, ...listMeta({ page: page.page, limit, total, sortKey: page.sortKey }) };
}

const requests = (query) => runList(ApiRequestLog, query, { filter: requestFilter(query), sortable: { at: "at", status: "status", ms: "ms", route: "route", method: "method" } });
const webhooks = (query) =>
  runList(WebhookLog, query, { filter: webhookFilter(query), sortable: { at: "at", ms: "ms", outcome: "outcome", event: "event", amount: "amount" }, projection: { summary: 0 } });
const emails = (query) => runList(EmailLog, query, { filter: emailFilter(query), sortable: { at: "at", status: "status", kind: "kind", to: "to" } });

async function webhook(id) {
  return WebhookLog.findById(id).lean();
}

const fullName = (p) => [p.firstName, p.lastName].filter(Boolean).join(" ") || null;
async function actorsById(rows) {
  const ids = [...new Set(rows.filter((r) => r.actorId).map((r) => String(r.actorId)))];
  const found = new Map();
  if (!ids.length) return found;
  const pick = "firstName lastName email";
  const [admins, users] = await Promise.all([Admin.find({ _id: { $in: ids } }).select(pick).lean(), User.find({ _id: { $in: ids } }).select(pick).lean()]);
  for (const p of [...users, ...admins]) found.set(String(p._id), { name: fullName(p), email: p.email || null });
  return found;
}
async function audit(query) {
  return runList(AdminAuditLog, query, {
    filter: auditFilter(query),
    sortable: { at: "createdAt", action: "action" },
    shape: async (rows) => {
      const actors = await actorsById(rows);
      return rows.map((r) => {
        const person = r.actorId ? actors.get(String(r.actorId)) : null;
        return {
          _id: r._id,
          at: r.createdAt,
          action: r.action,
          actor: { kind: r.actorKind || "admin", id: r.actorId ? String(r.actorId) : null, name: person ? person.name : null, email: person ? person.email : null },
          target: { type: r.targetType, id: r.targetId ? String(r.targetId) : null, key: r.targetKey || null },
          details: r.details === undefined ? null : r.details,
        };
      });
    },
  });
}

// --- summary: the last 24 hours ------------------------------------------------
const fold = (groups) => Object.fromEntries(groups.map((g) => [g._id, g.n]));
async function summary() {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [reqGroups, hookGroups, mailGroups, auditTotal] = await Promise.all([
    ApiRequestLog.aggregate([
      { $match: { at: { $gte: since } } },
      { $group: { _id: { $cond: [{ $gte: ["$status", 500] }, "server", { $cond: [{ $gte: ["$status", 400] }, "client", "ok"] }] }, n: { $sum: 1 } } },
    ]),
    WebhookLog.aggregate([{ $match: { at: { $gte: since } } }, { $group: { _id: "$outcome", n: { $sum: 1 } } }]),
    EmailLog.aggregate([{ $match: { at: { $gte: since } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    AdminAuditLog.countDocuments({ createdAt: { $gte: since } }),
  ]);
  const r = fold(reqGroups);
  const hooks = fold(hookGroups);
  const mails = fold(mailGroups);
  const hookSum = (pred) => Object.entries(hooks).reduce((n, [k, v]) => n + (pred(k) ? v : 0), 0);
  return {
    success: true,
    since,
    requests: { recorded: (r.ok || 0) + (r.client || 0) + (r.server || 0), serverErrors: r.server || 0, clientErrors: r.client || 0 },
    webhooks: { total: hookSum(() => true), rejected: hookSum((k) => k.startsWith("rejected")), errors: hookSum((k) => k === "error"), ignored: hookSum((k) => k.startsWith("ignored")) },
    emails: { sent: mails.sent || 0, failed: mails.failed || 0, blocked: mails.blocked || 0, skipped: mails.skipped || 0 },
    audit: { total: auditTotal },
    retentionDays: { requests: ttlSeconds.requests / DAY_SECONDS, emails: ttlSeconds.emails / DAY_SECONDS, webhooks: ttlSeconds.webhooks / DAY_SECONDS },
    requestLog: opsLog.requestLogSettings(),
  };
}

module.exports = { FilterError, requests, webhooks, webhook, emails, audit, summary };
