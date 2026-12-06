// While the platform email switch pauses guest and host sign-in codes, the
// sign-in endpoints say so (503 EMAIL_PAUSED) BEFORE they save a code, create
// an account or count against the person's hourly allowance; admin sign-in
// codes and reserved test addresses are unaffected. Brevo itself is stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const h = require("./setup");

const User = () => require("../../models/User");
const rateLimits = () => require("mongoose").connection.collection("rate_limits");

const calls = [];
const realPost = axios.post;
const IP = "198.51.100.77"; // not loopback, so the per-address limits really count
let AT;

const call = (path, body) => h.api("POST", path, { body, headers: { "x-forwarded-for": IP } });
const setSwitch = async (body) => assert.equal((await h.api("PATCH", "/admin/email-control", { token: AT, body })).status, 200);
const login = (email, extra = {}) => call("/login/request-otp", { email, ...extra });
const register = (email) => call("/register/request-otp", { firstName: "Reg", lastName: "Test", phoneNumber: String(9100000000 + Math.floor(Math.random() * 99999999)), email, dob: "1990-01-01" });

test.before(async () => {
  await h.start();
  AT = h.adminToken(await h.makeAdmin({ email: "paused-super@gmail.com" }));
  axios.post = async (url, payload) => {
    calls.push({ url, to: payload.to[0].email, otp: payload.params && payload.params.otp });
    return { status: 201, data: { messageId: `<m${calls.length}@brevo>` } };
  };
  Object.assign(process.env, { BREVO_API_KEY: "test-brevo-key", LOGIN_OTP_TEMPLATE_ID: "10", REGISTRATION_OTP_TEMPLATE_ID: "11" });
  delete process.env.EMAIL_DISABLED;
});
test.after(async () => {
  axios.post = realPost;
  await h.stop();
});
test.beforeEach(async () => {
  calls.length = 0;
  await rateLimits().deleteMany({});
  await require("../../models/SiteSetting").collection.deleteMany({ _id: "email_control" });
  require("../../services/emailControl").__resetCache();
});

test("emails off with sign-in codes kept (the default): codes are still sent", async () => {
  await setSwitch({ enabled: false });
  const u = await h.makeUser({ email: "paused-a@gmail.com", isVerified: true });
  const r = await login(u.email);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.code, "OTP_SENT");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, "paused-a@gmail.com");
});

test("codes paused: login answers 503 EMAIL_PAUSED and saves no code, sends nothing, counts nothing", async () => {
  const u = await h.makeUser({ email: "paused-b@gmail.com", isVerified: true });
  const before = (await User().findById(u._id).lean()).otp;
  await setSwitch({ enabled: false, keepSignInCodes: false });
  const r = await login(u.email);
  assert.equal(r.status, 503, JSON.stringify(r.body));
  assert.equal(r.body.code, "EMAIL_PAUSED");
  assert.equal(r.body.success, false);
  assert.equal(r.body.statusCode, 503);
  assert.equal(r.body.requestType, "LOGIN_OTP_REQUEST");
  assert.match(r.body.message, /can't be sent right now/);
  assert.equal(calls.length, 0, "nothing reached Brevo");
  assert.deepEqual((await User().findById(u._id).lean()).otp, before, "no code was saved");
  assert.equal(await rateLimits().countDocuments(), 0, "the person's hourly allowance is untouched");
  // the same request once emails are back on is an ordinary success and does count
  await setSwitch({ enabled: true });
  assert.equal((await login(u.email)).status, 200);
  assert.ok((await rateLimits().countDocuments()) > 0);
});

test("codes paused: the refused attempt is visible in the email log as blocked, so the owner can see who could not sign in", async () => {
  const EmailLog = require("../../models/EmailLog");
  await EmailLog.deleteMany({});
  await setSwitch({ enabled: false, keepSignInCodes: false });
  const u = await h.makeUser({ email: "paused-seen@gmail.com", isVerified: true });
  assert.equal((await login(u.email)).status, 503);
  assert.equal((await register("paused-seen-new@gmail.com")).status, 503);
  await require("../../services/opsLog").flush();
  const rows = await EmailLog.find().sort({ at: 1, _id: 1 }).lean();
  assert.deepEqual(rows.map((r) => [r.to, r.kind, r.status, r.reason]), [["paused-seen@gmail.com", "code", "blocked", "codes_off"], ["paused-seen-new@gmail.com", "code", "blocked", "codes_off"]]);
  // an admin is never refused, so nothing is logged as blocked for one
  await EmailLog.deleteMany({});
  const roleAdmin = await h.makeUser({ email: "paused-seen-admin@gmail.com", role: "admin", isVerified: true });
  assert.equal((await login(roleAdmin.email, { admin: true })).status, 200);
  await require("../../services/opsLog").flush();
  assert.deepEqual((await EmailLog.find().lean()).map((r) => r.status), ["sent"]);
});

test("codes paused: registration (new and unverified accounts) answers 503 and creates and sends nothing", async () => {
  await setSwitch({ enabled: false, keepSignInCodes: false });
  const fresh = await register("paused-new@gmail.com");
  assert.equal(fresh.status, 503, JSON.stringify(fresh.body));
  assert.equal(fresh.body.code, "EMAIL_PAUSED");
  assert.equal(fresh.body.requestType, "REGISTRATION_OTP_REQUEST");
  assert.equal(await User().countDocuments({ email: "paused-new@gmail.com" }), 0, "no account for a code that cannot be sent");

  const pending = await h.makeUser({ email: "paused-pending@gmail.com", phoneNumber: "9100000555" }); // not verified yet
  const again = await register(pending.email);
  assert.equal(again.status, 503);
  assert.equal((await User().findById(pending._id).lean()).otp, undefined, "no code saved for the resend either");
  assert.equal(calls.length, 0);
  assert.equal(await rateLimits().countDocuments(), 0);
});

test("codes paused: an admin still signs in (both admin endpoints), so emails can always be switched back on", async () => {
  await setSwitch({ enabled: false, keepSignInCodes: false });
  const adminAccount = await h.makeAdmin({ email: "paused-admin@gmail.com", isVerified: true });
  const viaAdminRoute = await call("/admin/request-otp", { email: adminAccount.email });
  assert.equal(viaAdminRoute.status, 200, JSON.stringify(viaAdminRoute.body));
  const roleAdmin = await h.makeUser({ email: "paused-role-admin@gmail.com", role: "admin", isVerified: true });
  const viaLogin = await login(roleAdmin.email, { admin: true });
  assert.equal(viaLogin.status, 200, JSON.stringify(viaLogin.body));
  assert.deepEqual(calls.map((c) => c.to), ["paused-admin@gmail.com", "paused-role-admin@gmail.com"]);

  // asking for the admin treatment without being an admin changes nothing
  const guest = await h.makeUser({ email: "paused-c@gmail.com", isVerified: true });
  const sneaky = await login(guest.email, { admin: true });
  assert.equal(sneaky.status, 403);
  assert.equal(sneaky.body.code, "ADMIN_ACCESS_DENIED");
  assert.equal(calls.length, 2);
});

test("codes paused: a reserved test address still follows the ordinary skip (dev and staging sign-ins keep working)", async () => {
  await setSwitch({ enabled: false, keepSignInCodes: false });
  const u = await h.makeUser({ email: "paused-d@example.test", isVerified: true });
  const r = await login(u.email);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(calls.length, 0, "a test address is never mailed");
});

test("if the owner pauses codes in the instant between the check and the send, the answer is still 503 EMAIL_PAUSED, not a 500", async () => {
  const control = require("../../services/emailControl");
  await setSwitch({ enabled: false, keepSignInCodes: false });
  const real = control.decide;
  let n = 0;
  control.decide = (state, kind) => (++n === 1 ? { allowed: true } : real(state, kind)); // the endpoint's check passes, the sender's does not
  try {
    const u = await h.makeUser({ email: "paused-race@gmail.com", isVerified: true });
    const r = await login(u.email);
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal(r.body.code, "EMAIL_PAUSED");
    assert.equal(r.body.requestType, "LOGIN_OTP_REQUEST");
    n = 0;
    const reg = await register("paused-race-new@gmail.com");
    assert.equal(reg.status, 503, JSON.stringify(reg.body));
    assert.equal(reg.body.code, "EMAIL_PAUSED");
    assert.equal(reg.body.requestType, "REGISTRATION_OTP_REQUEST");
  } finally {
    control.decide = real;
  }
  assert.equal(calls.length, 0);
});

test("the sender is the safety net: any other caller of a guest or host code gets EmailPausedError", async () => {
  await setSwitch({ enabled: false, keepSignInCodes: false });
  await assert.rejects(require("../../utils/loginOtpUtils").sendOTP("late@gmail.com", "123456", "L"), (e) => e.code === "EMAIL_PAUSED");
  assert.equal(calls.length, 0);
});
