// Read side of the admin logs (docs/admin-logs.md): API requests, incoming
// webhooks, emails and the audit trail, behind GET /admin/logs/* (admin only).
// A list answers with what a table row needs; the heavy parts of a record (a body,
// an answer, a payload, the values filled into a mail) stay out of it and come with
// the one record (GET /admin/logs/<log>/:id), together with the people and records
// it refers to: who made the call, which payment a webhook was about, which API
// request a mail or an audit entry belongs to.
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
const Payment = require("../models/Payment");
const ListingProperty = require("../models/ListingProperty");
const KycLogs = require("../models/KycLogs");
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

// People whose name or e-mail contains the text, so "what did Olivia do" can be asked in words.
async function peopleIdsMatching(search) {
  // an address, an id or a path is not a name: do not scan the people for it
  if (search.length < 3 || isObjectId(search) || search.startsWith("/") || /^(?=.*[0-9:.])[0-9a-f:.]+$/i.test(search)) return [];
  // every word must be a start or an end of a name (either way round), or the whole text is part of an e-mail
  const names = search.split(/\s+/).filter(Boolean).slice(0, 4).map((w) => ({ $or: [{ firstName: searchRegex(w) }, { lastName: searchRegex(w) }] }));
  const or = [{ email: searchRegex(search) }, names.length > 1 ? { $and: names } : names[0]];
  const [users, admins] = await Promise.all([
    User.find({ $or: or }).select("_id").limit(25).maxTimeMS(3000).lean(),
    Admin.find({ $or: or }).select("_id").limit(25).maxTimeMS(3000).lean(),
  ]);
  return [...users, ...admins].map((p) => String(p._id));
}

async function requestFilter(q) {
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
    const people = await peopleIdsMatching(search);
    f.$or = [{ route: rx }, { path: rx }, { ip: rx }, { code: rx }, { message: rx }, { rid: rx }, { host: rx }, { actorId: rx }, ...(people.length ? [{ actorId: { $in: people } }] : [])];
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
    f.$or = [{ orderId: rx }, { paymentId: rx }, { payoutId: rx }, { eventId: rx }, { rid: rx }];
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
    f.$or = [{ to: rx }, { subject: rx }, { messageId: rx }, { error: rx }, { rid: rx }, { "trigger.route": rx }];
  }
  return f;
}

async function auditFilter(q) {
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
      const people = await peopleIdsMatching(search);
      f.$or = [{ targetKey: rx }, { targetType: rx }, { ip: rx }, { route: rx }, { rid: rx }, ...(people.length ? [{ actorId: { $in: people.map((id) => new mongoose.Types.ObjectId(id)) } }] : [])];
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
    Model.countDocuments(filter).maxTimeMS(10000), // a slow scan on the free tier fails the one request instead of hanging
    Model.find(filter, projection).sort(page.sort).skip(skip).limit(limit).maxTimeMS(10000).lean(),
  ]);
  return { success: true, data: shape ? await shape(rows) : rows, ...listMeta({ page: page.page, limit, total, sortKey: page.sortKey }) };
}

// the parts of a record that make a list heavy: they come with the one record
const HEAVY_REQUEST = { body: 0, reply: 0, err: 0, headers: 0, query: 0 };
const HEAVY_WEBHOOK = { summary: 0, payload: 0, headers: 0, bodyPreview: 0 };
const HEAVY_EMAIL = { params: 0, text: 0 };

const fullName = (p) => [p.firstName, p.lastName].filter(Boolean).join(" ") || null;
// who: name, e-mail and role of each person behind an actorId, in two queries for the whole page
async function actorsById(rows) {
  const ids = [...new Set(rows.filter((r) => r.actorId).map((r) => String(r.actorId)))].filter((id) => isObjectId(id));
  const found = new Map();
  if (!ids.length) return found;
  const pick = "firstName lastName email role";
  const [admins, users] = await Promise.all([Admin.find({ _id: { $in: ids } }).select(pick).lean(), User.find({ _id: { $in: ids } }).select(pick).lean()]);
  for (const p of users) found.set(String(p._id), { name: fullName(p), email: p.email || null, role: p.role || "user" });
  for (const p of admins) found.set(String(p._id), { name: fullName(p), email: p.email || null, role: p.role || "admin" });
  return found;
}
function actorView(kind, id, people) {
  const person = id ? people.get(String(id)) : null;
  return { kind, id: id ? String(id) : null, name: person ? person.name : null, email: person ? person.email : null, role: person ? person.role : null };
}
async function withActors(rows) {
  const people = await actorsById(rows);
  return rows.map((r) => ({ ...r, actor: actorView(r.actorKind || "anonymous", r.actorId, people) }));
}

const requests = async (query) =>
  runList(ApiRequestLog, query, { filter: await requestFilter(query), sortable: { at: "at", status: "status", ms: "ms", route: "route", method: "method" }, projection: HEAVY_REQUEST, shape: withActors });
const webhooks = (query) =>
  runList(WebhookLog, query, { filter: webhookFilter(query), sortable: { at: "at", ms: "ms", outcome: "outcome", event: "event", amount: "amount" }, projection: HEAVY_WEBHOOK });
const emails = (query) => runList(EmailLog, query, { filter: emailFilter(query), sortable: { at: "at", status: "status", kind: "kind", to: "to" }, projection: HEAVY_EMAIL });

// --- the call a row belongs to (the same id in every log) -----------------------------------
const requestOf = (rid) => (rid ? ApiRequestLog.findOne({ rid }, "method route path status ms at ip").lean() : null);
async function relatedByRid(rid) {
  if (!rid) return { emails: [], audit: [], webhooks: [] };
  const [mails, trail, hooks] = await Promise.all([
    EmailLog.find({ rid }, "at to kind status subject templateId").sort({ at: 1 }).limit(10).lean(),
    AdminAuditLog.find({ rid }, "createdAt action targetType").sort({ createdAt: 1 }).limit(10).lean(),
    WebhookLog.find({ rid }, "at event outcome httpStatus").sort({ at: 1 }).limit(10).lean(),
  ]);
  return { emails: mails, audit: trail.map((a) => ({ _id: a._id, at: a.createdAt, action: a.action, targetType: a.targetType })), webhooks: hooks };
}
const withRequest = async (row) => {
  const request = await requestOf(row.rid);
  return request ? { ...row, request } : row;
};

async function requestDetail(id) {
  const row = await ApiRequestLog.findById(id).lean();
  if (!row) return null;
  const [people, related] = await Promise.all([actorsById([row]), relatedByRid(row.rid)]);
  return { ...row, actor: actorView(row.actorKind || "anonymous", row.actorId, people), related };
}

// the payment a webhook is about, and through it the booking
async function paymentFor(row) {
  const keys = [row.orderId && { orderId: row.orderId }, row.paymentId && { paymentId: row.paymentId }].filter(Boolean);
  if (!keys.length) return null;
  const p = await Payment.findOne({ $or: keys }, "status amount currency bookingId propertyId paymentType").lean();
  return p ? { _id: String(p._id), status: p.status, amount: p.amount, currency: p.currency, paymentType: p.paymentType, bookingId: p.bookingId ? String(p.bookingId) : null, propertyId: p.propertyId ? String(p.propertyId) : null } : null;
}
async function webhook(id) {
  const row = await WebhookLog.findById(id).lean();
  if (!row) return null;
  const [withReq, payment] = await Promise.all([withRequest(row), paymentFor(row)]);
  return payment ? { ...withReq, links: { payment } } : withReq;
}
async function emailDetail(id) {
  const row = await EmailLog.findById(id).lean();
  return row ? withRequest(row) : null;
}

// --- audit: what changed, to whom ---------------------------------------------------------
const SHORT = 200;
function short(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v.length > SHORT ? `${v.slice(0, SHORT)}…` : v;
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
  if (Array.isArray(v)) return short(v.map((x) => (x && typeof x === "object" && !x._bsontype ? JSON.stringify(x) : String(x))).join(", "));
  if (typeof v === "object") {
    if (v._bsontype) return String(v);
    try {
      return short(JSON.stringify(v));
    } catch {
      return null;
    }
  }
  return String(v);
}
const isPlain = (v) => v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !v._bsontype;
// nested values by their dotted path, three levels deep; a value that is not an object is the field "value"
function flatten(v, prefix = "", out = {}, depth = 0) {
  if (v === undefined || v === null) return out;
  if (isPlain(v) && depth < 3) {
    for (const [k, x] of Object.entries(v).slice(0, 50)) flatten(x, prefix ? `${prefix}.${k}` : k, out, depth + 1);
  } else out[prefix || "value"] = short(v);
  return out;
}
/** The before and after of an audit entry as a list of changed fields, and everything else the entry records as a list of facts. */
function diffDetails(details) {
  if (details === undefined || details === null) return { changes: [], info: [] };
  if (!isPlain(details)) return { changes: [], info: [{ field: "value", value: short(details) }] };
  const hasDiff = "before" in details || "after" in details;
  const changes = [];
  if (hasDiff) {
    const before = flatten(details.before);
    const after = flatten(details.after);
    for (const field of new Set([...Object.keys(after), ...Object.keys(before)])) {
      const from = before[field] ?? null;
      const to = after[field] ?? null;
      if (from !== to) changes.push({ field, from, to });
    }
  }
  const rest = Object.fromEntries(Object.entries(details).filter(([k]) => !(hasDiff && (k === "before" || k === "after"))));
  const info = Object.entries(flatten(rest)).slice(0, 30).map(([field, value]) => ({ field, value }));
  return { changes: changes.slice(0, 40), info };
}

const SETTING_LABELS = { email_control: "Platform emails switch", site_sections: "Website sections", home_hero: "Homepage banner" };
// a name for what an entry changed, in one query per kind of target for the whole page
async function targetLabels(rows) {
  const labels = new Map();
  const of = (type) => rows.filter((r) => r.targetType === type && r.targetId);
  const ids = (list) => [...new Set(list.map((r) => String(r.targetId)))];
  const people = (list) => (list.length ? Promise.all([User.find({ _id: { $in: ids(list) } }).select("firstName lastName").lean(), Admin.find({ _id: { $in: ids(list) } }).select("firstName lastName").lean()]) : [[], []]);
  const [[users, adminsA], [adminUsers, admins], listings, payments, kycs] = await Promise.all([
    people(of("User")),
    people(of("Admin")),
    of("ListingProperty").length ? ListingProperty.find({ _id: { $in: ids(of("ListingProperty")) } }).select("title").lean() : [],
    of("Payment").length ? Payment.find({ _id: { $in: ids(of("Payment")) } }).select("paymentId orderId status").lean() : [],
    of("KycLogs").length ? KycLogs.find({ _id: { $in: ids(of("KycLogs")) } }).select("userId type").lean() : [],
  ]);
  const named = new Map([...users, ...adminsA, ...adminUsers, ...admins].map((p) => [String(p._id), fullName(p)]));
  const titles = new Map(listings.map((l) => [String(l._id), l.title]));
  const pays = new Map(payments.map((p) => [String(p._id), `${p.paymentId || p.orderId} (${p.status})`]));
  const kycPeople = kycs.length ? await User.find({ _id: { $in: kycs.map((k) => k.userId).filter(Boolean) } }).select("firstName lastName").lean() : [];
  const kycNames = new Map(kycPeople.map((p) => [String(p._id), fullName(p)]));
  const kycById = new Map(kycs.map((k) => [String(k._id), kycNames.get(String(k.userId)) ? `KYC document of ${kycNames.get(String(k.userId))}` : null]));
  for (const r of rows) {
    let label = null;
    const id = r.targetId ? String(r.targetId) : null;
    if (r.targetType === "SiteSetting") label = SETTING_LABELS[r.targetKey] || null;
    else if (r.targetType === "User" || r.targetType === "Admin") label = named.get(id) || null;
    else if (r.targetType === "ListingProperty") label = titles.get(id) || (r.details && r.details.title) || null; // a deleted listing: the title the entry kept
    else if (r.targetType === "Payment") label = pays.get(id) || null;
    else if (r.targetType === "KycLogs") label = kycById.get(id) || null;
    labels.set(String(r._id), label);
  }
  return labels;
}

async function shapeAudit(rows) {
  const [people, labels] = await Promise.all([actorsById(rows), targetLabels(rows)]);
  return rows.map((r) => {
    const { changes, info } = diffDetails(r.details);
    return {
      _id: r._id,
      at: r.createdAt,
      action: r.action,
      actor: actorView(r.actorKind || "admin", r.actorId, people),
      target: { type: r.targetType, id: r.targetId ? String(r.targetId) : null, key: r.targetKey || null, label: labels.get(String(r._id)) ?? null },
      details: r.details === undefined ? null : r.details,
      changes,
      info,
      ...opsLog.compact({ ip: r.ip, ua: r.ua, method: r.method, route: r.route, country: r.country, ray: r.ray, rid: r.rid }),
    };
  });
}
async function audit(query) {
  return runList(AdminAuditLog, query, { filter: await auditFilter(query), sortable: { at: "createdAt", action: "action" }, shape: shapeAudit });
}
async function auditDetail(id) {
  const row = await AdminAuditLog.findById(id).lean();
  if (!row) return null;
  const [shaped] = await shapeAudit([row]);
  return withRequest(shaped);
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

module.exports = { FilterError, requests, requestDetail, webhooks, webhook, emails, emailDetail, audit, auditDetail, diffDetails, summary };
