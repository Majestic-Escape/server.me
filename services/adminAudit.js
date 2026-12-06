// Writes AdminAuditLog rows. Throws on failure — callers decide whether the
// action is fail-closed (KYC document access, rename/delete inside their
// transaction) — nothing here is best-effort.
//
// Besides who / what / before-after, an admin's row says where and how the
// action was made: the caller's address (an IPv6 one cut to its /64), the
// device, the call (method + route pattern) and the id of the API request,
// the same id the request log and the mail log hold. A scheduled task has no
// caller, so its row has none of these.
const AdminAuditLog = require("../models/AdminAuditLog");
const authz = require("../middleware/authz");
const opsLog = require("./opsLog");
const requestContext = require("./requestContext");

// Where and how the call being handled was made. Without a request given it is the call that is running now
// (services/requestContext.js); a scheduled task has none, and its rows say nothing here.
function callerOf(given) {
  const ctx = requestContext.current();
  const req = given || (ctx && ctx.req);
  if (!req) return {};
  const headers = req.headers || {};
  const country = opsLog.clean(headers["cf-ipcountry"], 2);
  return opsLog.compact({
    ip: opsLog.maskIp(req.ip),
    ua: opsLog.clean(headers["user-agent"], 300),
    method: opsLog.clean(req.method, 10),
    route: opsLog.clean(opsLog.routeOf(req), 120),
    country: country && /^[A-Za-z0-9]{2}$/.test(country) ? country.toUpperCase() : undefined,
    ray: opsLog.clean(headers["cf-ray"], 40),
    rid: ctx && opsLog.clean(ctx.rid, 32),
  });
}

async function record(req, action, { targetType, targetId, targetKey }, details = {}, { session } = {}) {
  const actor = await authz.resolveActor(req);
  if (!actor || actor.kind !== "admin") throw new Error("audit: admin actor required");
  const rows = await AdminAuditLog.create(
    [{ actorId: actor.id, actorKind: "admin", action, targetType, targetId, targetKey, details, ...callerOf(req) }],
    session ? { session } : {},
  );
  return rows[0];
}

// Scheduled maintenance (no person acted): actorKind "system", no actorId.
async function recordSystem(action, { targetType, targetId, targetKey }, details = {}, { session } = {}) {
  const rows = await AdminAuditLog.create([{ actorKind: "system", action, targetType, targetId, targetKey, details }], session ? { session } : {});
  return rows[0];
}

module.exports = { record, recordSystem, callerOf };
