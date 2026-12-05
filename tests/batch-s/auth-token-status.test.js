// A token that does not verify must end the session on every client, so authMiddleware answers 401, the
// contract the admin and the site already follow (401 = signed out, 403 = signed in but not allowed). It used
// to answer 403 "Invalid token", which both clients read as "forbidden" and kept the session: after the JWT
// secret rotation (2026-12-05) the admin sat on a dead dashboard with an "Invalid token" toast and was never
// signed out. A backend fault while checking a VALID token must not look like a dead session either (every
// client would sign people out during a database blip), so that is a 500.
const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = "current-secret-for-tests-0123456789abcdef";
const authMiddleware = require("../../middleware/authMiddleware");
const User = require("../../models/User");

const USER_ID = "64f1c2a3b4c5d6e7f8a9b0c1";
const sign = (claims = {}, secret = process.env.JWT_SECRET, opts = {}) =>
  jwt.sign({ userId: USER_ID, admin: 0, tokenVersion: 0, ...claims }, secret, opts);

// Runs a middleware against a fake request; resolves what it answered (or that it called next).
async function run(mw, token, method = "GET") {
  const out = { nexted: false };
  const req = { method, headers: token === undefined ? {} : { authorization: `Bearer ${token}` } };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await mw(req, res, () => { out.nexted = true; });
  return { ...out, req };
}

async function withUser(findById, fn) {
  const real = User.findById;
  User.findById = findById;
  try { return await fn(); } finally { User.findById = real; }
}

test("a token signed with a rotated-out secret answers 401 AUTH_TOKEN_INVALID (signs the client out)", async () => {
  const r = await run(authMiddleware, sign({}, "rotated-out-secret"));
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "AUTH_TOKEN_INVALID");
  assert.equal(r.body.message, "Invalid token");
  assert.equal(r.body.statusCode, 401, "the body repeats the real status");
  assert.equal(r.nexted, false);
});

test("an admin-shaped token (no admin claim) signed with the old secret is refused the same way", async () => {
  const r = await run(authMiddleware, jwt.sign({ userId: USER_ID, firstName: "A" }, "rotated-out-secret"));
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "AUTH_TOKEN_INVALID");
});

test("garbage and structurally broken tokens answer 401 AUTH_TOKEN_INVALID", async () => {
  for (const token of ["abc.def.ghi", "not-a-jwt", "a.b", "null", "undefined", "%%%"]) {
    const r = await run(authMiddleware, token);
    assert.equal(r.status, 401, token);
    assert.equal(r.body.code, "AUTH_TOKEN_INVALID", token);
    assert.equal(r.nexted, false, token);
  }
});

test("a token that is not valid yet (nbf in the future) is a dead session too", async () => {
  const r = await run(authMiddleware, sign({ nbf: Math.floor(Date.now() / 1000) + 3600 }));
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "AUTH_TOKEN_INVALID");
});

test("an alg:none token is refused, never accepted", async () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const forged = `${b64({ alg: "none", typ: "JWT" })}.${b64({ userId: USER_ID, admin: 0, tokenVersion: 0 })}.`;
  const r = await run(authMiddleware, forged);
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "AUTH_TOKEN_INVALID");
  assert.equal(r.nexted, false);
});

test("an expired token keeps its own answer: 401 AUTH_TOKEN_EXPIRED", async () => {
  const r = await run(authMiddleware, sign({}, process.env.JWT_SECRET, { expiresIn: -10 }));
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "AUTH_TOKEN_EXPIRED");
});

test("no token keeps its own answer: 401 AUTH_TOKEN_MISSING", async () => {
  const r = await run(authMiddleware, undefined);
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "AUTH_TOKEN_MISSING");
});

test("a database failure while checking a VALID token is a 500, never a 401/403 that signs the user out", async () => {
  await withUser(() => Promise.reject(new Error("MongoNetworkError: connection refused")), async () => {
    const r = await run(authMiddleware, sign());
    assert.equal(r.status, 500);
    assert.equal(r.body.code, "AUTH_VERIFICATION_ERROR");
    assert.notEqual(r.body.code, "AUTH_TOKEN_INVALID");
    assert.equal(r.body.statusCode, 500);
    assert.equal(r.nexted, false);
  });
});

test("a banned user keeps 403 USER_BANNED and a missing user keeps 404", async () => {
  await withUser(() => Promise.resolve({ status: { banned: true }, tokenVersion: 0 }), async () => {
    const r = await run(authMiddleware, sign());
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "USER_BANNED");
  });
  await withUser(() => Promise.resolve(null), async () => {
    const r = await run(authMiddleware, sign());
    assert.equal(r.status, 404);
    assert.equal(r.body.code, "USER_NOT_FOUND");
  });
});

test("a revoked session (tokenVersion moved on) keeps 401 TOKEN_INVALIDATED", async () => {
  await withUser(() => Promise.resolve({ status: {}, tokenVersion: 5 }), async () => {
    const r = await run(authMiddleware, sign({ tokenVersion: 4 }));
    assert.equal(r.status, 401);
    assert.equal(r.body.code, "TOKEN_INVALIDATED");
  });
});

test("authMiddleware.optional: no header passes, a stale header is refused with 401 like any other route", async () => {
  const none = await run(authMiddleware.optional, undefined);
  assert.equal(none.nexted, true);
  assert.equal(none.status, undefined);
  const stale = await run(authMiddleware.optional, sign({}, "rotated-out-secret"));
  assert.equal(stale.status, 401);
  assert.equal(stale.body.code, "AUTH_TOKEN_INVALID");
  assert.equal(stale.nexted, false);
});

test("authMiddleware.soft never refuses: a stale token is simply anonymous on public routes", async () => {
  const r = await run(authMiddleware.soft, sign({}, "rotated-out-secret"));
  assert.equal(r.nexted, true);
  assert.equal(r.status, undefined);
  assert.equal(await authMiddleware.softActor(r.req), null);
});
