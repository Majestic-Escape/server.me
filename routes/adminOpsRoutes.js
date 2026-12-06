// Admin operations: the platform email switch and the log viewers. Mounted at
// /api/v1/admin next to routes/adminRoutes.js; every route is admin-only.
const express = require("express");
const ops = require("../controllers/adminOpsController");
const authMiddleware = require("../middleware/authMiddleware");
const { requireAdmin } = require("../middleware/authz");

const router = express.Router();
const admin = [authMiddleware, requireAdmin];

router.get("/email-control", ...admin, ops.getEmailControl);
router.patch("/email-control", ...admin, ops.updateEmailControl);

module.exports = router;
