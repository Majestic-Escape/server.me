// Restricted audit trail of admin actions (Batch A2). One row per admin
// mutation or sensitive read, written in the same transaction as the change
// (rename, delete) or before the bytes leave the server (KYC documents).
//
// PII policy: ids, the before/after names of a rename (that *is* the audit),
// a deleted listing's title/host id/photo keys and the KYC log id — never
// emails, document bytes or full URLs. Console logs never carry any of it.
// Where and how the action was made (an admin's row only): the caller's address
// (IPv6 cut to its /64), user agent, method + route pattern, country and the id of
// the API request (services/adminAudit.js).
const mongoose = require("mongoose");

const ACTIONS = [
  "user.rename",
  "listing.delete",
  "kyc.document.view",
  "kyc.document.download",
  "kyc.document.manual_verify",
  "admin.create",
  // an admin renaming their own account (PATCH /admin/me/name); target: Admin, or User for a role-admin user
  "admin.rename",
  // homepage hero (services/siteHero.js); target: SiteSetting "home_hero"
  "site.hero.stage",
  "site.hero.discard",
  "site.hero.publish",
  "site.hero.alt",
  "site.hero.reset",
  "site.hero.draft_expire",
  // website sections switches (services/siteSections.js); target: SiteSetting "site_sections", details { before, after }
  "site.sections.update",
  // platform email switch (services/emailControl.js); target: SiteSetting "email_control", details { before, after }
  "email.control.update",
  // refunds owed (services/refunds.js): an admin retried one now, or recorded it as paid another way; target: Payment
  "refund.retried",
  "refund.settled_manually",
];
// Targets that are singleton documents with a string id instead of an ObjectId.
const KEYED_TARGETS = ["SiteSetting"];

const adminAuditLogSchema = new mongoose.Schema(
  {
    // "system": scheduled maintenance (a hero draft expiring) — no person acted
    actorId: { type: mongoose.Schema.Types.ObjectId, required: function () { return this.actorKind !== "system"; } },
    actorKind: { type: String, enum: ["admin", "host", "system"], default: "admin" },
    action: { type: String, enum: ACTIONS, required: true },
    targetType: { type: String, required: true },
    targetId: { type: mongoose.Schema.Types.ObjectId, required: function () { return !KEYED_TARGETS.includes(this.targetType); } },
    targetKey: { type: String },
    details: { type: mongoose.Schema.Types.Mixed },
    createdAt: { type: Date, default: Date.now },
    // --- where and how (added 2026-12-06; older rows and scheduled tasks lack them) ---
    ip: String,
    ua: String,
    method: String,
    route: String,
    country: String,
    ray: String,
    rid: String,
  },
  { versionKey: false },
);

adminAuditLogSchema.index({ targetId: 1, createdAt: -1 });
adminAuditLogSchema.index({ action: 1, createdAt: -1 });
// the admin audit viewer (services/adminLogs.js): newest first, and by actor
adminAuditLogSchema.index({ createdAt: -1 });
adminAuditLogSchema.index({ actorId: 1, createdAt: -1 });
adminAuditLogSchema.index({ rid: 1 }, { name: "rid", sparse: true }); // the rows of the same API call

const AdminAuditLog = mongoose.model("AdminAuditLog", adminAuditLogSchema);
AdminAuditLog.ACTIONS = ACTIONS;
module.exports = AdminAuditLog;
