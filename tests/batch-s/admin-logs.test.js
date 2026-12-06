// The admin log viewers: GET /admin/logs/{summary,requests,webhooks,emails,audit}
// and /admin/logs/webhooks/:id. Admin only, paged / sorted / filtered by the
// shared list contract (utils/listQuery.js), every filter value validated, no
// operator or pattern from the query ever reaches the database. Node's test
// runner + in-memory replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const h = require("./setup");

const ApiRequestLog = () => require("../../models/ApiRequestLog");
const WebhookLog = () => require("../../models/WebhookLog");
const EmailLog = () => require("../../models/EmailLog");
const AdminAuditLog = () => require("../../models/AdminAuditLog");

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const ago = (ms) => new Date(Date.now() - ms);
let ADMIN, AT, GT, HT, BT, GHOST, ROLE_ADMIN, GUEST;
// `get(path)` is the admin; `get(path, undefined)` is a caller with no token at all (a default parameter would turn it back into the admin)
const get = (path, ...rest) => h.api("GET", `/admin/logs${path}`, { token: rest.length ? rest[0] : AT });

async function seed() {
  await Promise.all([ApiRequestLog().deleteMany({}), WebhookLog().deleteMany({}), EmailLog().deleteMany({}), AdminAuditLog().deleteMany({})]);
  const req = (i, over = {}) => ({ at: ago(i * MIN), method: "GET", route: "/api/v1/site/sections", status: 200, ms: 10 + i, ip: "198.51.100.1", internal: false, ua: "jest", actorKind: "anonymous", ...over });
  await ApiRequestLog().collection.insertMany([
    req(1, { method: "POST", route: "/api/v1/booking/", status: 500, ms: 2400, actorKind: "user", actorId: "64b000000000000000000111", code: "SERVER_ERROR", ip: "203.0.113.5" }),
    req(2, { method: "PATCH", route: "/api/v1/admin/email-control", status: 400, ms: 12, actorKind: "admin", actorId: String(ADMIN._id), code: "INVALID_FIELDS" }),
    req(3, { route: "/api/v1/wp-admin/setup-config.php", status: 404, ms: 3, ip: "192.0.2.77" }),
    req(4, { status: 200, internal: true, ip: "127.0.0.1", actorKind: "anonymous" }),
    req(5, { method: "POST", route: "/api/v1/login/request-otp", status: 429, code: "TOO_MANY_REQUESTS", ip: "192.0.2.78" }),
    req(6, { status: 401, code: "AUTH_TOKEN_EXPIRED", actorKind: "anonymous" }),
    req(60 * 30, { status: 200, route: "/api/v1/old/enough", ms: 5 }), // 30 h old: outside the 24 h summary
    ...Array.from({ length: 20 }, (_, i) => req(10 + i, { route: `/api/v1/bulk/${i}`, status: 200 })),
  ]);
  await WebhookLog().collection.insertMany([
    { at: ago(1 * MIN), provider: "razorpay", event: "payment.captured", eventId: "evt_1", signature: "valid", outcome: "processed", httpStatus: 200, ms: 40, bodyBytes: 900, orderId: "order_A1", paymentId: "pay_A1", amount: 2340000, currency: "INR", summary: { payment: { id: "pay_A1", status: "captured" } } },
    { at: ago(2 * MIN), provider: "razorpay", event: "payment.captured", eventId: "evt_2", signature: "valid", outcome: "ignored_unknown_order", httpStatus: 200, ms: 8, orderId: "order_B2", paymentId: "pay_B2", amount: 100, currency: "INR" },
    { at: ago(3 * MIN), provider: "razorpay", signature: "invalid", outcome: "rejected_signature", httpStatus: 400, ms: 1, bodyBytes: 120 },
    { at: ago(4 * MIN), provider: "razorpay", event: "payout.processed", signature: "valid", outcome: "no_match", httpStatus: 200, ms: 5, payoutId: "pout_C3", amount: 880000, currency: "INR" },
    { at: ago(5 * MIN), provider: "razorpay", event: "payment.captured", signature: "valid", outcome: "error", httpStatus: 500, ms: 90, error: "database down" },
    { at: ago(60 * 30 * MIN), provider: "razorpay", event: "order.paid", signature: "valid", outcome: "processed", httpStatus: 200, ms: 9 },
  ]);
  await EmailLog().collection.insertMany([
    { at: ago(1 * MIN), to: "asha@example.com", kind: "template", templateId: 8, status: "sent", messageId: "<m1@brevo>", httpStatus: 201, ms: 300 },
    { at: ago(2 * MIN), to: "ben@example.com", kind: "notification", subject: "Payout update", status: "failed", httpStatus: 400, error: "Template not found", ms: 100 },
    { at: ago(3 * MIN), to: "cara@example.com", kind: "template", templateId: 9, status: "blocked", reason: "emails_off", ms: 1 },
    { at: ago(4 * MIN), to: "dev@x.test", kind: "code", status: "skipped", reason: "test_address", ms: 0 },
    { at: ago(5 * MIN), to: "admin@example.com", kind: "admin_code", templateId: 10, status: "sent", messageId: "<m2@brevo>", ms: 200 },
    { at: ago(60 * 30 * MIN), to: "old@example.com", kind: "template", templateId: 1, status: "sent", ms: 1 },
  ]);
  await AdminAuditLog().collection.insertMany([
    { actorId: ADMIN._id, actorKind: "admin", action: "email.control.update", targetType: "SiteSetting", targetKey: "email_control", details: { before: { enabled: true }, after: { enabled: false } }, createdAt: ago(1 * MIN) },
    { actorId: ROLE_ADMIN._id, actorKind: "admin", action: "user.rename", targetType: "User", targetId: GUEST._id, details: { before: "A", after: "B" }, createdAt: ago(2 * MIN) },
    { actorKind: "system", action: "site.hero.draft_expire", targetType: "SiteSetting", targetKey: "home_hero", createdAt: ago(3 * MIN) },
    { actorId: new mongoose.Types.ObjectId("64b0000000000000000000aa"), actorKind: "admin", action: "listing.delete", targetType: "ListingProperty", targetId: new mongoose.Types.ObjectId("64b0000000000000000000bb"), createdAt: ago(4 * MIN) },
    { actorId: ADMIN._id, actorKind: "admin", action: "site.sections.update", targetType: "SiteSetting", targetKey: "site_sections", createdAt: ago(60 * 30 * MIN) },
  ]);
}

test.before(async () => {
  await h.start();
  // This file seeds the request log itself and counts its rows: the app must not add rows of its own for the test's
  // API calls, whatever REQUEST_LOG the whole suite runs with (the suite is also run once with it on).
  process.env.REQUEST_LOG = "off";
  require("../../services/opsLog").__resetConfig();
  ADMIN = await h.makeAdmin({ firstName: "Olivia", lastName: "Owner", email: "olivia@example.com" });
  AT = h.adminToken(ADMIN);
  GUEST = await h.makeUser({ firstName: "Gita", lastName: "Guest" });
  GT = h.userToken(GUEST);
  HT = h.userToken(await h.makeUser({ role: "host" }));
  BT = h.adminToken(await h.makeAdmin({ status: { active: false, banned: true } }));
  ROLE_ADMIN = await h.makeUser({ role: "admin", firstName: "Rita", lastName: "Role" });
  GHOST = require("jsonwebtoken").sign({ userId: "64b000000000000000000003", firstName: "Ghost" }, process.env.JWT_SECRET, { expiresIn: "1h" });
  await seed();
});
test.after(async () => h.stop());

const PATHS = ["/summary", "/requests", "/webhooks", "/emails", "/audit"];

test("authorization: anonymous 401, guests and hosts 403, banned or deleted admins 401, on every log endpoint", async () => {
  const id = (await WebhookLog().findOne().lean())._id;
  for (const path of [...PATHS, `/webhooks/${id}`]) {
    for (const [label, token, status] of [["anonymous", undefined, 401], ["guest", GT, 403], ["host", HT, 403], ["banned admin", BT, 401], ["deleted admin", GHOST, 401]]) {
      const r = await get(path, token);
      assert.equal(r.status, status, `${path} as ${label}: ${JSON.stringify(r.body)}`);
    }
    const ok = await fetch(`${h.baseUrl()}/admin/logs${path}`, { headers: { authorization: `Bearer ${AT}` } });
    assert.equal(ok.status, 200, path);
    assert.match(ok.headers.get("cache-control") || "", /no-store/);
  }
  assert.equal((await get("/requests", h.userToken(ROLE_ADMIN))).status, 200, "a user whose role is admin is an admin");
});

test("requests: newest first with the shared paging block; filters narrow it; sort keys are an allow-list", async () => {
  const first = await get("/requests?limit=10");
  assert.equal(first.status, 200);
  assert.equal(first.body.success, true);
  assert.equal(first.body.data.length, 10);
  assert.equal(first.body.total, 27);
  assert.deepEqual([first.body.page, first.body.limit, first.body.totalPages, first.body.hasMore, first.body.sort], [1, 10, 3, true, "at:desc"]);
  const times = first.body.data.map((r) => new Date(r.at).getTime());
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  assert.deepEqual(Object.keys(first.body.data[0]).sort(), ["_id", "actorId", "actorKind", "at", "code", "internal", "ip", "method", "ms", "route", "status", "ua"].filter((k) => k in first.body.data[0]).sort());
  const last = await get("/requests?limit=10&page=3");
  assert.equal(last.body.data.length, 7);
  assert.equal(last.body.hasMore, false);

  const ids = (r) => r.body.data.map((x) => x.status);
  assert.deepEqual(ids(await get("/requests?status=5xx")), [500]);
  assert.deepEqual(ids(await get("/requests?status=4xx")).sort(), [400, 401, 404, 429]);
  assert.deepEqual(ids(await get("/requests?status=404")), [404]);
  assert.equal((await get("/requests?method=POST")).body.total, 2);
  assert.equal((await get("/requests?actor=admin")).body.total, 1);
  assert.equal((await get("/requests?actor=anonymous")).body.total, 25);
  assert.equal((await get("/requests?traffic=internal")).body.total, 1);
  assert.equal((await get("/requests?traffic=public")).body.total, 26);
  assert.equal((await get("/requests?minMs=1000")).body.total, 1);
  assert.equal((await get("/requests?q=email-control")).body.total, 1);
  assert.equal((await get("/requests?q=192.0.2.77")).body.total, 1);
  assert.equal((await get("/requests?q=AUTH_TOKEN_EXPIRED")).body.total, 1);
  assert.equal((await get(`/requests?q=${ADMIN._id}`)).body.total, 1);
  assert.equal((await get("/requests?status=4xx&method=POST")).body.total, 1);

  const slowFirst = await get("/requests?sort=ms:desc&limit=2");
  assert.deepEqual(slowFirst.body.data.map((r) => r.ms), [2400, 39]);
  assert.equal(slowFirst.body.sort, "ms:desc");
  assert.equal((await get("/requests?sort=ip:asc")).body.sort, "at:desc", "a key that is not allow-listed falls back to the default");
  assert.equal((await get("/requests?limit=1000")).body.limit, 100, "the page size is clamped");
});

test("a page size of 0, a negative one or text never means 'every row': the viewer falls back to 20", async () => {
  for (const limit of ["0", "-3", "abc", ""]) {
    const r = await get(`/requests?limit=${limit}`);
    assert.equal(r.status, 200, limit);
    assert.equal(r.body.limit, 20, `limit=${limit}`);
    assert.equal(r.body.data.length, 20, `limit=${limit}`);
  }
  const second = await get("/requests?limit=0&page=2");
  assert.equal(second.body.data.length, 7, "the second page of 20 starts at row 21");
  assert.equal((await get("/audit?limit=0")).body.limit, 20, "the audit trail never expires: it must not be dumped whole either");
});

test("an absurd page number is an empty page, not a database error", async () => {
  for (const page of ["99999999999999999999", "1e400", "9007199254740993", "-5", "0"]) {
    const r = await get(`/requests?page=${page}`);
    assert.equal(r.status, 200, `page=${page}: ${JSON.stringify(r.body).slice(0, 120)}`);
    assert.ok(Array.isArray(r.body.data));
  }
  assert.equal((await get("/requests?page=99999999999999999999")).body.data.length, 0);
  assert.equal((await get("/requests?page=-5")).body.page, 1);
});

test("requests: a date range limits by time and a bad value is a 400, not an unfiltered list", async () => {
  const from = new Date(Date.now() - 10 * MIN).toISOString();
  assert.equal((await get(`/requests?from=${encodeURIComponent(from)}`)).body.total, 6);
  const to = new Date(Date.now() - 5 * MIN - 5000).toISOString();
  assert.equal((await get(`/requests?to=${encodeURIComponent(to)}&from=${encodeURIComponent(new Date(Date.now() - 20 * MIN).toISOString())}`)).body.total >= 1, true);
  for (const bad of ["from=yesterday", "to=2026-13-45", "from=%00", "minMs=abc", "status=7xx", "status=20", "method=TRACE", "actor=root", "traffic=all-of-it"]) {
    const r = await get(`/requests?${bad}`);
    assert.equal(r.status, 400, bad);
    assert.equal(r.body.code, "INVALID_FILTER", bad);
  }
});

test("a query value that is an object or an array can never become a database operator", async () => {
  for (const path of ["/requests?status[$ne]=1", "/requests?q[$regex]=.*", "/requests?actor[$gt]=", "/requests?q=a&q=b", "/emails?status[$ne]=sent", "/emails?q[$ne]=x", "/webhooks?outcome[$in][]=processed", "/audit?action[$ne]=x", "/audit?q[$gt]=", "/requests?sort[$ne]=at", "/requests?page[$gt]=1&limit[$gt]=1"]) {
    const r = await get(path);
    assert.ok([200, 400].includes(r.status), `${path} → ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
    if (r.status === 200) assert.ok(r.body.total <= 27, `${path} must not widen the result`);
  }
});

test("a search text is a literal, not a pattern: a pathological regex returns at once and an over-long text is cut", async () => {
  const started = Date.now();
  const r = await get(`/requests?q=${encodeURIComponent("(a+)+$")}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 0);
  assert.equal((await get(`/requests?q=${encodeURIComponent(".*")}`)).body.total, 0, ".* matches nothing literal");
  assert.equal((await get(`/requests?q=${"x".repeat(5000)}`)).status, 200);
  assert.ok(Date.now() - started < 3000);
});

test("webhooks: filters, no payload in the list, the summary in the detail", async () => {
  const all = await get("/webhooks");
  assert.equal(all.body.total, 6);
  assert.ok(all.body.data.every((r) => r.summary === undefined), "the list carries no summary");
  assert.deepEqual((await get("/webhooks?outcome=processed")).body.data.map((r) => r.paymentId || r.event).sort(), ["order.paid", "pay_A1"]);
  assert.equal((await get("/webhooks?signature=invalid")).body.total, 1);
  assert.equal((await get("/webhooks?event=payout.processed")).body.total, 1);
  assert.equal((await get("/webhooks?q=pay_B2")).body.total, 1);
  assert.equal((await get("/webhooks?q=evt_1")).body.total, 1);
  assert.equal((await get("/webhooks?q=order_A1")).body.total, 1);
  assert.equal((await get("/webhooks?q=pout_C3")).body.total, 1);
  assert.equal((await get("/webhooks?sort=amount:desc&limit=1")).body.data[0].amount, 2340000);
  assert.equal((await get("/webhooks?outcome=whatever")).status, 400);
  const row = (await get("/webhooks?q=pay_A1")).body.data[0];
  const detail = await get(`/webhooks/${row._id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.data.summary, { payment: { id: "pay_A1", status: "captured" } });
  assert.equal((await get("/webhooks/not-an-id")).status, 404);
  assert.equal((await get(`/webhooks/${new mongoose.Types.ObjectId()}`)).status, 404);
});

test("emails: filters by status, kind and text; only the log's own fields come back", async () => {
  const all = await get("/emails");
  assert.equal(all.body.total, 6);
  assert.deepEqual((await get("/emails?status=sent")).body.data.map((r) => r.to).sort(), ["admin@example.com", "asha@example.com", "old@example.com"]);
  assert.equal((await get("/emails?status=blocked")).body.data[0].reason, "emails_off");
  assert.equal((await get("/emails?kind=admin_code")).body.total, 1);
  assert.equal((await get("/emails?q=ben@")).body.total, 1);
  assert.equal((await get("/emails?q=payout%20update")).body.total, 1, "subject text");
  assert.equal((await get("/emails?q=%3Cm1%40brevo%3E")).body.total, 1, "provider message id");
  assert.equal((await get("/emails?status=failed")).body.data[0].error, "Template not found");
  assert.equal((await get("/emails?status=lost")).status, 400);
  assert.equal((await get("/emails?kind=spam")).status, 400);
  const keys = new Set(all.body.data.flatMap((r) => Object.keys(r)));
  for (const forbidden of ["params", "html", "text", "body", "otp"]) assert.ok(!keys.has(forbidden), forbidden);
});

test("audit: newest first, actor names resolved, filters by action, actor kind and id; createdAt is served as at", async () => {
  const all = await get("/audit");
  assert.equal(all.body.total, 5);
  assert.equal(all.body.data[0].action, "email.control.update");
  assert.deepEqual(all.body.data[0].actor, { kind: "admin", id: String(ADMIN._id), name: "Olivia Owner", email: "olivia@example.com" });
  assert.deepEqual(all.body.data[0].target, { type: "SiteSetting", id: null, key: "email_control" });
  assert.deepEqual(all.body.data[0].details, { before: { enabled: true }, after: { enabled: false } });
  assert.ok(new Date(all.body.data[0].at).getTime() > Date.now() - 5 * MIN);
  const byAction = Object.fromEntries(all.body.data.map((r) => [r.action, r]));
  assert.equal(byAction["user.rename"].actor.name, "Rita Role", "an admin-role user is resolved too");
  assert.equal(byAction["user.rename"].target.id, String(GUEST._id));
  assert.deepEqual(byAction["site.hero.draft_expire"].actor, { kind: "system", id: null, name: null, email: null });
  assert.equal(byAction["listing.delete"].actor.name, null, "an actor that no longer exists is shown by id only");
  assert.equal(byAction["listing.delete"].actor.id, "64b0000000000000000000aa");
  assert.equal((await get("/audit?action=user.rename")).body.total, 1);
  assert.equal((await get("/audit?actorKind=system")).body.total, 1);
  assert.equal((await get(`/audit?q=${ADMIN._id}`)).body.total, 2, "by actor id");
  assert.equal((await get(`/audit?q=${GUEST._id}`)).body.total, 1, "by target id");
  assert.equal((await get("/audit?q=site_sections")).body.total, 1, "by target key");
  assert.equal((await get("/audit?action=nope")).status, 400);
  assert.equal((await get("/audit?sort=action:asc&limit=1")).body.data[0].action, "email.control.update");
});

test("summary: the last 24 hours at a glance, with the retention and sampling a reader needs to interpret the numbers", async () => {
  const r = await get("/summary");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.requests, { recorded: 26, serverErrors: 1, clientErrors: 4 });
  assert.deepEqual(r.body.webhooks, { total: 5, rejected: 1, errors: 1, ignored: 1 });
  assert.deepEqual(r.body.emails, { sent: 2, failed: 1, blocked: 1, skipped: 1 });
  assert.deepEqual(r.body.audit, { total: 4 });
  assert.deepEqual(r.body.retentionDays, { requests: 7, emails: 30, webhooks: 90 });
  assert.equal(typeof r.body.requestLog.enabled, "boolean");
  assert.equal(typeof r.body.requestLog.sample, "number");
  assert.ok(new Date(r.body.since).getTime() <= Date.now() - 23 * HOUR);
});
