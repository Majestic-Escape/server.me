// Admin operations: the platform email switch (services/emailControl.js).
// The log viewers (services/adminLogs.js) are served from here too. Every
// route requires [authMiddleware, requireAdmin] in routes/adminOpsRoutes.js and
// answers no-store (the global default).
const authz = require("../middleware/authz");
const emailControl = require("../services/emailControl");
const adminLogs = require("../services/adminLogs");

function fail(res, status, code, message) {
  return res.status(status).json({ success: false, code, message, statusCode: status });
}
function serverError(res, err, what) {
  console.error(`[admin-ops] ${what} failed`, err && (err.code || err.name || err.message));
  return fail(res, 500, "SERVER_ERROR", "Something went wrong. Please try again.");
}

// --- log viewers (services/adminLogs.js) -------------------------------------
// A refused filter is a 400 the screen can show; anything else is a 500 with no detail.
function logError(res, err, what) {
  if (err && err.code === "INVALID_FILTER") return fail(res, 400, "INVALID_FILTER", err.message);
  return serverError(res, err, what);
}
const viewer = (name, fn) => async (req, res) => {
  try {
    return res.json(await fn(req.query));
  } catch (err) {
    return logError(res, err, `${name} log`);
  }
};
exports.logsSummary = viewer("summary", () => adminLogs.summary());
exports.logsRequests = viewer("requests", adminLogs.requests);
exports.logsWebhooks = viewer("webhooks", adminLogs.webhooks);
exports.logsEmails = viewer("emails", adminLogs.emails);
exports.logsAudit = viewer("audit", adminLogs.audit);

// GET /admin/logs/<log>/:id: the whole record of one row, with the people and records it refers to
const detail = (name, fn) => async (req, res) => {
  try {
    const row = await fn(req.params.id);
    if (!row) return fail(res, 404, "NOT_FOUND", "Not found");
    return res.json({ success: true, data: row });
  } catch (err) {
    return logError(res, err, `${name} log detail`);
  }
};
exports.logsRequest = detail("request", adminLogs.requestDetail);
exports.logsWebhook = detail("webhook", adminLogs.webhook);
exports.logsEmail = detail("email", adminLogs.emailDetail);
exports.logsAuditEntry = detail("audit", adminLogs.auditDetail);

// GET /admin/email-control
exports.getEmailControl = async (req, res) => {
  try {
    return res.json({ success: true, ...(await emailControl.getAdmin()) });
  } catch (err) {
    return serverError(res, err, "email control read");
  }
};

// PATCH /admin/email-control  { enabled?: boolean, keepSignInCodes?: boolean }
exports.updateEmailControl = async (req, res) => {
  try {
    const out = await emailControl.update(req, await authz.resolveActor(req), req.body);
    return res.status(out.status).json(out.body);
  } catch (err) {
    return serverError(res, err, "email control update");
  }
};
