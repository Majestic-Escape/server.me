// Platform email switch (admin Settings): the stored setting, its admin-only
// read and update, the audit row, and the table of what is still sent while
// emails are off. Node's test runner + in-memory replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const SiteSetting = () => require("../../models/SiteSetting");
const AdminAuditLog = () => require("../../models/AdminAuditLog");
const control = () => require("../../services/emailControl");

const DOC = "email_control";
const DEFAULTS = { enabled: true, keepSignInCodes: true };
const doc = () => SiteSetting().collection.findOne({ _id: DOC });
const audits = () => AdminAuditLog().find({ action: "email.control.update" }).sort({ createdAt: 1 }).lean();
const read = (token = AT) => h.api("GET", "/admin/email-control", { token });
const patch = (body, token = AT) => h.api("PATCH", "/admin/email-control", { token, body });

let ADMIN, AT, GT, HT, BT, RAT, GHOST;

async function reset() {
  await SiteSetting().collection.deleteMany({ _id: DOC });
  await AdminAuditLog().deleteMany({ action: "email.control.update" });
  control().__resetCache();
  process.env.EMAIL_CONTROL_CACHE_MS = "0"; // the harness default: every read hits the database
}

test.before(async () => {
  await h.start();
  ADMIN = await h.makeAdmin();
  AT = h.adminToken(ADMIN);
  GT = h.userToken(await h.makeUser());
  HT = h.userToken(await h.makeUser({ role: "host" }));
  BT = h.adminToken(await h.makeAdmin({ status: { active: false, banned: true } }));
  RAT = h.userToken(await h.makeUser({ role: "admin" }));
  GHOST = require("jsonwebtoken").sign({ userId: "64b000000000000000000003", firstName: "Ghost" }, process.env.JWT_SECRET, { expiresIn: "1h" });
});
test.after(async () => h.stop());
test.beforeEach(reset);

test("read: everything on before any save, and a read never creates the document", async () => {
  const r = await read();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true, control: DEFAULTS, updatedAt: null });
  assert.equal(await doc(), null);
});

test("a stored value that is not true/false reads as the default (fail open)", async () => {
  await SiteSetting().collection.insertOne({ _id: DOC, enabled: "no", keepSignInCodes: 0, version: 2 });
  assert.deepEqual((await read()).body.control, DEFAULTS);
  await SiteSetting().collection.updateOne({ _id: DOC }, { $set: { enabled: false, keepSignInCodes: false } });
  assert.deepEqual((await read()).body.control, { enabled: false, keepSignInCodes: false });
});

test("authorization: anonymous 401, guests and hosts 403, banned or deleted admins 401; nothing is written", async () => {
  for (const [method, body] of [["GET", undefined], ["PATCH", { enabled: false }]]) {
    for (const [label, token, status] of [["anonymous", undefined, 401], ["guest", GT, 403], ["host", HT, 403], ["banned admin", BT, 401], ["deleted admin", GHOST, 401]]) {
      const r = await h.api(method, "/admin/email-control", { token, body });
      assert.equal(r.status, status, `${method} as ${label}: ${JSON.stringify(r.body)}`);
    }
  }
  assert.equal(await doc(), null, "nothing written");
  assert.equal((await audits()).length, 0, "nothing audited");
  const ok = await fetch(`${h.baseUrl()}/admin/email-control`, { headers: { authorization: `Bearer ${AT}` } });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("cache-control") || "", /no-store/);
  assert.equal((await read(RAT)).status, 200, "a user whose role is admin is an admin");
});

test("update accepts only true/false for enabled and keepSignInCodes: anything else is refused and changes nothing", async () => {
  const bodies = [[], {}, [{ enabled: false }], { enabled: "false" }, { enabled: 0 }, { enabled: null }, { keepSignInCodes: "true" }, { foo: true }, { enabled: false, foo: true }, { enabled: { $ne: true } }];
  for (const body of bodies) {
    const r = await patch(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.code, "INVALID_FIELDS", JSON.stringify(body));
  }
  for (const [body, type] of [['{"__proto__":{"enabled":false}}', "application/json"], ["enabled=false", "application/x-www-form-urlencoded"], ["", "application/json"]]) {
    const res = await fetch(`${h.baseUrl()}/admin/email-control`, { method: "PATCH", headers: { "content-type": type, authorization: `Bearer ${AT}` }, body });
    assert.equal(res.status, 400, `${type} ${body}`);
  }
  assert.equal({}.enabled, undefined, "no prototype pollution");
  assert.equal(await doc(), null, "nothing written");
  assert.equal((await audits()).length, 0, "nothing audited");
});

test("update saves, bumps the version and writes one audit row with before and after; an identical save changes nothing and is not audited", async () => {
  const first = await patch({ enabled: false });
  assert.equal(first.status, 200);
  assert.equal(first.body.changed, true);
  assert.deepEqual(first.body.control, { enabled: false, keepSignInCodes: true });
  let stored = await doc();
  assert.equal(stored.enabled, false);
  assert.equal(stored.keepSignInCodes, true);
  assert.equal(stored.version, 1);
  assert.equal(String(stored.updatedBy), String(ADMIN._id));
  assert.ok(stored.updatedAt instanceof Date);
  let rows = await audits();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].targetType, "SiteSetting");
  assert.equal(rows[0].targetKey, DOC);
  assert.equal(String(rows[0].actorId), String(ADMIN._id));
  assert.deepEqual(rows[0].details, { before: DEFAULTS, after: { enabled: false, keepSignInCodes: true } });

  const same = await patch({ enabled: false });
  assert.equal(same.status, 200);
  assert.equal(same.body.changed, false);
  assert.equal((await doc()).version, 1, "version unchanged");
  assert.equal((await audits()).length, 1, "no new audit row");

  const second = await patch({ keepSignInCodes: false });
  assert.deepEqual(second.body.control, { enabled: false, keepSignInCodes: false });
  assert.equal((await doc()).version, 2);
  rows = await audits();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].details.before, { enabled: false, keepSignInCodes: true });
  assert.deepEqual((await read()).body.control, { enabled: false, keepSignInCodes: false });
});

test("two saves at the same moment both land and are both audited", async () => {
  const [a, b] = await Promise.all([patch({ enabled: false }), patch({ keepSignInCodes: false })]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.deepEqual((await read()).body.control, { enabled: false, keepSignInCodes: false });
  assert.equal((await audits()).length, 2);
  assert.equal((await doc()).version, 2);
});

test("decide(): what is sent in each state (admin sign-in codes always)", () => {
  const { decide } = control();
  const on = { enabled: true, keepSignInCodes: false };
  for (const kind of ["admin_code", "code", "template", "notification"]) assert.equal(decide(on, kind).allowed, true, `on/${kind}`);

  const codesKept = { enabled: false, keepSignInCodes: true };
  assert.equal(decide(codesKept, "admin_code").allowed, true);
  assert.equal(decide(codesKept, "code").allowed, true);
  assert.deepEqual(decide(codesKept, "template"), { allowed: false, reason: "emails_off" });
  assert.deepEqual(decide(codesKept, "notification"), { allowed: false, reason: "emails_off" });

  const allOff = { enabled: false, keepSignInCodes: false };
  assert.equal(decide(allOff, "admin_code").allowed, true, "an admin can always sign in to switch emails back on");
  assert.deepEqual(decide(allOff, "code"), { allowed: false, reason: "codes_off" });
  assert.deepEqual(decide(allOff, "template"), { allowed: false, reason: "emails_off" });
  assert.deepEqual(decide(allOff, "notification"), { allowed: false, reason: "emails_off" });
  assert.deepEqual(decide(allOff, "something-new"), { allowed: false, reason: "emails_off" }, "an unknown kind is treated as ordinary mail");
});

test("getState: never throws, falls back to the last known value, and is cached per instance", async () => {
  const c = control();
  await patch({ enabled: false });
  assert.deepEqual(await c.getState(), { enabled: false, keepSignInCodes: true });

  // the database fails: the last known answer is kept (still off), not a crash and not "on"
  const coll = SiteSetting().collection;
  const real = coll.findOne;
  coll.findOne = async () => {
    throw new Error("db down");
  };
  try {
    assert.deepEqual(await c.getState(), { enabled: false, keepSignInCodes: true });
    c.__resetCache();
    assert.deepEqual(await c.getState(), DEFAULTS, "never read successfully: fail open");
  } finally {
    coll.findOne = real;
  }

  // cached: a direct database change is not seen until the cache lapses; a save through the API is seen at once
  process.env.EMAIL_CONTROL_CACHE_MS = "60000";
  c.__resetCache();
  assert.equal((await c.getState()).enabled, false);
  await SiteSetting().collection.updateOne({ _id: DOC }, { $set: { enabled: true } });
  assert.equal((await c.getState()).enabled, false, "still the cached answer");
  await patch({ enabled: false });
  await patch({ enabled: true });
  assert.equal((await c.getState()).enabled, true, "this instance sees its own save at once");
});
