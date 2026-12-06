// Admin operations: the platform email switch and the log viewers. Mounted at
// /api/v1/admin next to routes/adminRoutes.js; every route is admin-only.
const express = require("express");
const ops = require("../controllers/adminOpsController");
const authMiddleware = require("../middleware/authMiddleware");
const { requireAdmin } = require("../middleware/authz");
const { validateParam } = require("../middleware/validateObjectId");

const router = express.Router();
const admin = [authMiddleware, requireAdmin];

router.get("/email-control", ...admin, ops.getEmailControl);
router.patch("/email-control", ...admin, ops.updateEmailControl);

router.get("/logs/summary", ...admin, ops.logsSummary);
router.get("/logs/requests", ...admin, ops.logsRequests);
router.get("/logs/requests/:id", ...admin, validateParam("id"), ops.logsRequest);
router.get("/logs/webhooks", ...admin, ops.logsWebhooks);
router.get("/logs/webhooks/:id", ...admin, validateParam("id"), ops.logsWebhook);
router.get("/logs/emails", ...admin, ops.logsEmails);
router.get("/logs/emails/:id", ...admin, validateParam("id"), ops.logsEmail);
router.get("/logs/audit", ...admin, ops.logsAudit);
router.get("/logs/audit/:id", ...admin, validateParam("id"), ops.logsAuditEntry);

module.exports = router;
