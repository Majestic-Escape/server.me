// "Become a host" by code (used by the mobile app): POST /host/host-profile/send-otp then /verify-otp.
// send-otp used to answer 500 on every call (the OTP helper was imported as if the module were the function)
// and never mailed the code. Now it mails a 6-digit code to the signed-in account's own address through the
// one mail sender, and while sign-in codes are paused it answers 503 EMAIL_PAUSED before saving anything.
// Brevo itself is stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const h = require("./setup");

const User = () => require("../../models/User");
const calls = [];
const realPost = axios.post;
let failMail = false;
let AT;

const send = (token) => h.api("POST", "/host/host-profile/send-otp", { token });
const verify = (token, body) => h.api("POST", "/host/host-profile/verify-otp", { token, body });
const codeIn = (html) => (String(html).match(/<strong>(\d{6})<\/strong>/) || [])[1];

test.before(async () => {
  await h.start();
  AT = h.adminToken(await h.makeAdmin({ email: "hp-super@gmail.com" }));
  axios.post = async (url, payload) => {
    if (failMail) throw Object.assign(new Error("provider down"), { response: { status: 502, data: { message: "provider down" } } });
    calls.push({ url, to: payload.to[0].email, html: payload.htmlContent });
    return { status: 201, data: { messageId: `<m${calls.length}@brevo>` } };
  };
  Object.assign(process.env, { BREVO_API_KEY: "test-brevo-key" });
  delete process.env.EMAIL_DISABLED;
});
test.after(async () => {
  axios.post = realPost;
  await h.stop();
});
test.beforeEach(async () => {
  calls.length = 0;
  failMail = false;
  await require("../../models/SiteSetting").collection.deleteMany({ _id: "email_control" });
  require("../../services/emailControl").__resetCache();
});

test("send-otp needs a signed-in user", async () => {
  assert.equal((await send()).status, 401);
  assert.equal((await send("garbage")).status, 401);
  assert.equal(calls.length, 0);
});

test("send-otp mails a 6-digit code to the account's own address and saves it for 10 minutes", async () => {
  const u = await h.makeUser({ email: "hp-a@gmail.com", firstName: "Asha" });
  const r = await send(h.userToken(u));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.message, "OTP sent successfully.");
  assert.equal(calls.length, 1, "one mail");
  assert.equal(calls[0].to, "hp-a@gmail.com");
  const code = codeIn(calls[0].html);
  assert.match(code, /^\d{6}$/);
  const saved = (await User().findById(u._id).lean()).otp;
  assert.equal(saved.value, code, "the mailed code is the saved code");
  const left = saved.expiry - Date.now();
  assert.ok(left > 9 * 60 * 1000 && left <= 10 * 60 * 1000, `valid for about 10 minutes (${left} ms)`);
});

test("send-otp: a locked account gets 403 and nothing is sent; an unknown account 404", async () => {
  const u = await h.makeUser({ email: "hp-b@gmail.com" });
  await User().updateOne({ _id: u._id }, { $set: { lockUntil: new Date(Date.now() + 60 * 1000) } });
  assert.equal((await send(h.userToken(u))).status, 403);
  assert.equal(calls.length, 0);
  const ghost = h.userToken({ _id: "64b000000000000000000009", role: "user", email: "ghost@gmail.com", tokenVersion: 0 });
  assert.equal((await send(ghost)).status, 404);
});

test("send-otp while sign-in codes are paused: 503 EMAIL_PAUSED, no code saved, nothing sent", async () => {
  const u = await h.makeUser({ email: "hp-c@gmail.com" });
  assert.equal((await h.api("PATCH", "/admin/email-control", { token: AT, body: { enabled: false, keepSignInCodes: false } })).status, 200);
  const r = await send(h.userToken(u));
  assert.equal(r.status, 503, JSON.stringify(r.body));
  assert.equal(r.body.code, "EMAIL_PAUSED");
  assert.equal(calls.length, 0);
  assert.ok(!(await User().findById(u._id).lean()).otp || !(await User().findById(u._id).lean()).otp.value, "no code saved");
});

test("send-otp: when the mail provider fails the answer is a clean 500, never a crash", async () => {
  const u = await h.makeUser({ email: "hp-d@gmail.com" });
  failMail = true;
  const r = await send(h.userToken(u));
  assert.equal(r.status, 500);
  assert.equal(r.body.message, "Internal server error.");
});

test("verify-otp: the right code makes the account a host with the new names, and the code works once", async () => {
  const u = await h.makeUser({ email: "hp-e@gmail.com", firstName: "Old", lastName: "Name" });
  await send(h.userToken(u));
  const code = codeIn(calls[0].html);
  const r = await verify(h.userToken(u), { otp: code, firstName: "Asha", lastName: "Rao", bio: "Hello" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const after = await User().findById(u._id).lean();
  assert.equal(after.role, "host");
  assert.equal(after.firstName, "Asha");
  assert.equal(after.lastName, "Rao");
  assert.ok(!after.otp || !after.otp.value, "the code is spent");
  assert.equal((await verify(h.userToken(u), { otp: code, firstName: "Asha", lastName: "Rao" })).status, 400, "the same code does not work twice");
});

test("verify-otp: a wrong or expired code is refused, five wrong codes lock the account", async () => {
  const u = await h.makeUser({ email: "hp-f@gmail.com" });
  await send(h.userToken(u));
  const code = codeIn(calls[0].html);
  const wrong = code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 4; i++) assert.equal((await verify(h.userToken(u), { otp: wrong, firstName: "A", lastName: "B" })).status, 400);
  assert.equal((await User().findById(u._id).lean()).role, "user");
  assert.equal((await verify(h.userToken(u), { otp: wrong, firstName: "A", lastName: "B" })).status, 400);
  assert.equal((await verify(h.userToken(u), { otp: code, firstName: "A", lastName: "B" })).status, 403, "locked after five misses, even for the right code");
  const v = await h.makeUser({ email: "hp-g@gmail.com" });
  await send(h.userToken(v));
  await User().updateOne({ _id: v._id }, { $set: { "otp.expiry": Date.now() - 1000 } });
  assert.equal((await verify(h.userToken(v), { otp: codeIn(calls[calls.length - 1].html), firstName: "A", lastName: "B" })).status, 400, "an expired code is refused");
});

test("verify-otp: names with contact details are refused (422) and the account stays a guest", async () => {
  const u = await h.makeUser({ email: "hp-h@gmail.com" });
  await send(h.userToken(u));
  const r = await verify(h.userToken(u), { otp: codeIn(calls[0].html), firstName: "Call me 9876543210", lastName: "Rao" });
  assert.equal(r.status, 422, JSON.stringify(r.body));
  assert.equal((await User().findById(u._id).lean()).role, "user");
});
