// Sliding admin sessions: POST /api/v1/admin/refresh-token swaps a valid, at
// least a day old admin token for a fresh 7-day one, so an admin who keeps the
// portal open does not have to sign in again every week. Hard rules: only a
// valid admin token (banned / revoked / expired / forged tokens get nothing), the
// claims are copied exactly (so the token keeps working the way it did), and a
// session can never be extended past ADMIN_SESSION_MAX_DAYS (30) from the
// original sign-in (`sessionStart`). Node's test runner + in-memory replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const h = require("./setup");

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const sign = (claims, opts = { expiresIn: "7d" }) => jwt.sign(claims, process.env.JWT_SECRET, opts);
const refresh = (token) => h.api("POST", "/admin/refresh-token", { token });
const verify = (token) => jwt.verify(token, process.env.JWT_SECRET);

let ADMIN, BANNED, ROLE_ADMIN, GUEST, HOST;
// an admin token the way adminController issues it, but signed `ageDays` ago
const aged = (admin, ageDays, extra = {}) => sign({ userId: String(admin._id), firstName: admin.firstName, iat: now() - Math.round(ageDays * DAY), ...extra });

test.before(async () => {
  await h.start();
  ADMIN = await h.makeAdmin({ firstName: "Olive" });
  BANNED = await h.makeAdmin({ status: { active: false, banned: true } });
  ROLE_ADMIN = await h.makeUser({ role: "admin", firstName: "Rita" });
  GUEST = await h.makeUser();
  HOST = await h.makeUser({ role: "host" });
});
test.after(async () => h.stop());
test.beforeEach(() => {
  delete process.env.ADMIN_SESSION_MAX_DAYS;
});

test("only a valid admin token can ask: anonymous, guests, hosts, banned, deleted, expired and forged tokens get nothing", async () => {
  const ghost = sign({ userId: "64b000000000000000000003", firstName: "Ghost", iat: now() - 2 * DAY });
  const expired = sign({ userId: String(ADMIN._id), firstName: "Olive", iat: now() - 9 * DAY });
  const forged = jwt.sign({ userId: String(ADMIN._id), firstName: "Olive", iat: now() - 2 * DAY }, "not-the-secret", { expiresIn: "7d" });
  for (const [label, token, status] of [["anonymous", undefined, 401], ["guest", h.userToken(GUEST), 403], ["host", h.userToken(HOST), 403], ["banned admin", aged(BANNED, 2), 401], ["deleted admin", ghost, 401], ["expired", expired, 401], ["forged", forged, 401]]) {
    const r = await refresh(token);
    assert.equal(r.status, status, `${label}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body && r.body.token, undefined, `${label} must not get a token`);
  }
});

test("a token younger than a day is left alone: nothing is minted", async () => {
  const token = h.adminToken(ADMIN);
  const r = await refresh(token);
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.equal(r.body.refreshed, false);
  assert.equal(r.body.token, undefined);
  assert.equal(new Date(r.body.expiresAt).getTime(), verify(token).exp * 1000);
});

test("a token a day old or more is replaced by a fresh 7-day one with the same claims, and it works", async () => {
  const old = aged(ADMIN, 2);
  const r = await refresh(old);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refreshed, true);
  const before = verify(old);
  const after = verify(r.body.token);
  assert.equal(after.userId, before.userId);
  assert.equal(after.firstName, before.firstName);
  assert.deepEqual(Object.keys(after).sort(), ["exp", "firstName", "iat", "sessionStart", "userId"], "the same claims plus sessionStart, nothing else");
  assert.ok(Math.abs(after.iat - now()) <= 5, "issued now");
  assert.equal(after.exp - after.iat, 7 * DAY, "7 days from now");
  assert.equal(after.sessionStart, before.iat, "the session began when the first token was issued");
  assert.equal(new Date(r.body.expiresAt).getTime(), after.exp * 1000);
  assert.equal((await h.api("GET", "/admin/me", { token: r.body.token })).status, 200, "the new token is an admin token");
  assert.equal((await h.api("GET", "/admin/me", { token: old })).status, 200, "the old token stays valid until it expires, as before");
});

test("the session start is carried along: a second hop keeps the original start", async () => {
  const start = now() - 20 * DAY;
  const secondHop = aged(ADMIN, 2, { sessionStart: start });
  const r = await refresh(secondHop);
  assert.equal(r.status, 200);
  assert.equal(verify(r.body.token).sessionStart, start);
  assert.equal(verify(r.body.token).exp - verify(r.body.token).iat, 7 * DAY);
});

test("a session cannot outlive 30 days from its first sign-in: the last token is shortened, then refused", async () => {
  const nearEnd = aged(ADMIN, 2, { sessionStart: now() - Math.round(29.5 * DAY) });
  const r = await refresh(nearEnd);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const claims = verify(r.body.token);
  assert.ok(Math.abs(claims.exp - (claims.sessionStart + 30 * DAY)) <= 2, "it ends exactly at the 30 day cap");
  assert.ok(claims.exp - now() < 1 * DAY, "less than a day is left of the last token");

  const pastEnd = aged(ADMIN, 2, { sessionStart: now() - 31 * DAY });
  const refused = await refresh(pastEnd);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.code, "SESSION_MAX_AGE");
  assert.equal(refused.body.token, undefined);

  // an unreasonable or future sessionStart is ignored, not trusted
  const odd = aged(ADMIN, 2, { sessionStart: now() + 5 * DAY });
  const oddRes = await refresh(odd);
  assert.equal(oddRes.status, 200);
  assert.equal(verify(oddRes.body.token).sessionStart, verify(odd).iat);
});

test("an admin-role user's token keeps its admin and tokenVersion claims, and a revoked one cannot be refreshed", async () => {
  const claims = { userId: String(ROLE_ADMIN._id), firstName: "Rita", tokenVersion: ROLE_ADMIN.tokenVersion || 0, admin: 1, iat: now() - 2 * DAY };
  const r = await refresh(sign(claims));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const after = verify(r.body.token);
  assert.equal(after.admin, 1);
  assert.equal(after.tokenVersion, claims.tokenVersion);
  assert.equal((await h.api("GET", "/admin/me", { token: r.body.token })).status, 200);

  await require("../../models/User").updateOne({ _id: ROLE_ADMIN._id }, { $inc: { tokenVersion: 1 } }); // sessions revoked
  assert.equal((await refresh(sign(claims))).status, 401, "a revoked session cannot be renewed");
  assert.equal((await h.api("GET", "/admin/me", { token: r.body.token })).status, 401, "and the token it already got stops working too");
});

test("ADMIN_SESSION_MAX_DAYS=0 switches renewing off: the old token is answered as 'nothing to do'", async () => {
  process.env.ADMIN_SESSION_MAX_DAYS = "0";
  const r = await refresh(aged(ADMIN, 2));
  assert.equal(r.status, 200);
  assert.equal(r.body.refreshed, false);
  assert.equal(r.body.token, undefined);
  process.env.ADMIN_SESSION_MAX_DAYS = "7";
  const capped = await refresh(aged(ADMIN, 2, { sessionStart: now() - 6 * DAY }));
  assert.equal(capped.status, 200);
  assert.ok(verify(capped.body.token).exp - verify(capped.body.token).sessionStart <= 7 * DAY + 2, "a shorter cap from the environment is obeyed");
});

test("renewing writes nothing and is never cached", async () => {
  const AdminAuditLog = require("../../models/AdminAuditLog");
  const before = await AdminAuditLog.countDocuments();
  const res = await fetch(`${h.baseUrl()}/admin/refresh-token`, { method: "POST", headers: { authorization: `Bearer ${aged(ADMIN, 2)}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") || "", /no-store/);
  await res.arrayBuffer(); // drain the body so the connection is released
  assert.equal(await AdminAuditLog.countDocuments(), before);
});
