// Admin operations: the platform email switch (services/emailControl.js).
// The log viewers (services/adminLogs.js) are served from here too. Every
// route requires [authMiddleware, requireAdmin] in routes/adminOpsRoutes.js and
// answers no-store (the global default).
const authz = require("../middleware/authz");
const emailControl = require("../services/emailControl");

function fail(res, status, code, message) {
  return res.status(status).json({ success: false, code, message, statusCode: status });
}
function serverError(res, err, what) {
  console.error(`[admin-ops] ${what} failed`, err && (err.code || err.name || err.message));
  return fail(res, 500, "SERVER_ERROR", "Something went wrong. Please try again.");
}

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
