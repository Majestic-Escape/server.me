// The audit trail says who changed what; since 2026-12-06 it also says from where and how:
// the caller's address (an IPv6 one cut to its /64), the device (user agent), the call
// (method + route pattern) and its request id, so an audit row can be matched with the API
// request log and with the mail that change sent. Scheduled tasks have no caller, so no such
// fields. Node's test runner + in-memory replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const AdminAuditLog = () => require("../../models/AdminAuditLog");
const opsLog = () => require("../../services/opsLog");
let AT;

async function switchEmails(enabled, headers = {}) {
  const res = await fetch(`${h.baseUrl()}/admin/email-control`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${AT}`, ...headers },
    body: JSON.stringify({ enabled }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return res;
}
const lastAudit = () => AdminAuditLog().findOne({ action: "email.control.update" }).sort({ createdAt: -1, _id: -1 }).lean();

test.before(async () => {
  await h.start();
  AT = h.adminToken(await h.makeAdmin());
});
test.after(async () => {
  process.env.REQUEST_LOG = "off";
  opsLog().__resetConfig();
  await h.stop();
});
test.beforeEach(async () => {
  await AdminAuditLog().deleteMany({});
  require("../../services/emailControl").__resetCache();
});

test("an audited action keeps the caller's address, device, route, country and the id of the request", async () => {
  Object.assign(process.env, { REQUEST_LOG: "on", REQUEST_LOG_SAMPLE: "1" });
  opsLog().__resetConfig();
  const res = await switchEmails(false, { "user-agent": "Mozilla/5.0 (X11; Linux) AuditTest/1.0", "cf-ipcountry": "IN", "cf-ray": "8abc-BOM", "x-forwarded-for": "198.51.100.9" });
  const row = await lastAudit();
  assert.equal(row.ip, "198.51.100.9");
  assert.equal(row.ua, "Mozilla/5.0 (X11; Linux) AuditTest/1.0");
  assert.equal(row.method, "PATCH");
  assert.equal(row.route, "/api/v1/admin/email-control");
  assert.equal(row.country, "IN");
  assert.equal(row.ray, "8abc-BOM");
  assert.equal(row.rid, res.headers.get("x-request-id"), "the same id as the API request log row and the response header");
  assert.deepEqual(row.details.after.enabled, false, "what changed is still there");
  await switchEmails(true);
});

test("with the request log off the row still says where and how, only without a request id", async () => {
  process.env.REQUEST_LOG = "off";
  opsLog().__resetConfig();
  await switchEmails(false, { "user-agent": "AuditTest/2.0", "x-forwarded-for": "198.51.100.10" });
  const row = await lastAudit();
  assert.equal(row.ip, "198.51.100.10");
  assert.equal(row.ua, "AuditTest/2.0");
  assert.equal(row.route, "/api/v1/admin/email-control");
  assert.equal(row.rid, undefined);
  await switchEmails(true);
});

test("a long user agent is cut and spaced out; an IPv6 address is kept as its /64", async () => {
  process.env.REQUEST_LOG = "off";
  opsLog().__resetConfig();
  await switchEmails(false, { "user-agent": `Agent/1    ${"x".repeat(600)}`, "x-forwarded-for": "2001:db8:abcd:12:aaaa:bbbb:cccc:dddd" });
  const row = await lastAudit();
  assert.ok(row.ua.length <= 300 && !/[\u0000-\u001f]/.test(row.ua));
  assert.equal(row.ip, "2001:db8:abcd:12::/64");
  await switchEmails(true);
});

test("a scheduled task has no caller: its row carries no address, device or request id", async () => {
  const adminAudit = require("../../services/adminAudit");
  await adminAudit.recordSystem("site.hero.draft_expire", { targetType: "SiteSetting", targetKey: "home_hero" }, { slot: "desktop" });
  const row = await AdminAuditLog().findOne({ action: "site.hero.draft_expire" }).lean();
  for (const k of ["ip", "ua", "method", "route", "country", "rid"]) assert.equal(row[k], undefined, k);
});
