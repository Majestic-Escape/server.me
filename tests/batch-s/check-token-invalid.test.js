// /auth/check-token must make the site sign out a session whose token no longer verifies. The site
// (useCheckToken.js) tears the session down only for USER_BANNED and TOKEN_EXPIRED; a token signed with a
// rotated-out JWT_SECRET used to get a bare 400 and left people "signed in" with a dead token (2026-12-05).
const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = "current-secret-for-tests-0123456789abcdef";
const { checkToken } = require("../../controllers/authController");

function call(token) {
  const out = {};
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  return checkToken({ body: { token }, method: "POST" }, res).then(() => out);
}

test("a token signed with another secret asks the site to sign out", async () => {
  const old = jwt.sign({ userId: "64f1c2a3b4c5d6e7f8a9b0c1", admin: 0 }, "rotated-out-secret");
  const r = await call(old);
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "TOKEN_EXPIRED");
});

test("a malformed token asks the site to sign out too", async () => {
  const r = await call("not-a-jwt");
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "TOKEN_EXPIRED");
});

test("an expired token keeps its answer", async () => {
  const expired = jwt.sign({ userId: "64f1c2a3b4c5d6e7f8a9b0c1", admin: 0, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET);
  const r = await call(expired);
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "TOKEN_EXPIRED");
});
