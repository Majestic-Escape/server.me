// Fixed sign-in code for test accounts (dev and staging only). Those environments send no email, so testers
// sign in to the fake accounts on a reserved `.test` domain with TEST_LOGIN_CODE. Live never sets these two
// variables; without both (and a `.test` domain) every sign-in code stays random.
process.env.EMAIL_ALLOWLIST = "";

const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const { testLoginCodeFor } = require("../../utils/testLoginCode");
const User = () => require("../../models/User");
const Admin = () => require("../../models/Admin");

function setEnv(code, domain) {
  if (code === undefined) delete process.env.TEST_LOGIN_CODE;
  else process.env.TEST_LOGIN_CODE = code;
  if (domain === undefined) delete process.env.TEST_LOGIN_DOMAIN;
  else process.env.TEST_LOGIN_DOMAIN = domain;
}

async function post(p, body) {
  const res = await fetch(`${h.baseUrl()}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 200) + 20}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

test.after(async () => {
  setEnv(undefined, undefined);
  await h.stop();
});

test("fixed code for the test domain", () => {
  setEnv("246810", "majestic-escape-dev.test");
  assert.equal(testLoginCodeFor("Host@Majestic-Escape-Dev.test"), "246810");
});
test("real addresses get no fixed code", () => {
  setEnv("246810", "majestic-escape-dev.test");
  assert.equal(testLoginCodeFor("someone@gmail.com"), null);
  assert.equal(testLoginCodeFor("host@evil-majestic-escape-dev.test"), null);
  assert.equal(testLoginCodeFor("host@majestic-escape-dev.test.evil.com"), null);
});
test("domain must be .test", () => {
  setEnv("246810", "example.com");
  assert.equal(testLoginCodeFor("a@example.com"), null);
});
test("both settings required", () => {
  setEnv(undefined, "majestic-escape-dev.test");
  assert.equal(testLoginCodeFor("a@majestic-escape-dev.test"), null);
  setEnv("246810", undefined);
  assert.equal(testLoginCodeFor("a@majestic-escape-dev.test"), null);
});
test("code must be 6 digits", () => {
  setEnv("12345", "majestic-escape-dev.test");
  assert.equal(testLoginCodeFor("a@majestic-escape-dev.test"), null);
  setEnv("12345a", "majestic-escape-dev.test");
  assert.equal(testLoginCodeFor("a@majestic-escape-dev.test"), null);
});
test("not an email: no fixed code", () => {
  setEnv("246810", "majestic-escape-dev.test");
  assert.equal(testLoginCodeFor(undefined), null);
  assert.equal(testLoginCodeFor(""), null);
});

test("sign-in, admin sign-in and signup store the fixed code for test accounts, a random one otherwise", async () => {
  await h.start();
  setEnv("246810", "majestic-escape-dev.test");

  const host = await h.makeUser({ role: "host", email: "host@majestic-escape-dev.test", isVerified: true });
  const real = await h.makeUser({ email: "real.person@example.org", isVerified: true });
  for (const u of [host, real]) assert.equal((await post("/login/request-otp", { email: u.email })).status, 200);
  const hostOtp = (await User().findById(host._id).lean()).otp.value;
  const realOtp = (await User().findById(real._id).lean()).otp.value;
  assert.equal(hostOtp, "246810");
  assert.match(realOtp, /^\d{6}$/);
  assert.notEqual(realOtp, "246810");

  const admin = await h.makeAdmin({ email: "admin@majestic-escape-dev.test", isVerified: true });
  assert.equal((await post("/admin/request-otp", { email: admin.email })).status, 200);
  assert.equal((await Admin().findById(admin._id).lean()).otp.value, "246810");

  const signup = await post("/register/request-otp", {
    firstName: "Tess", lastName: "Guest", phoneNumber: "9000000444", email: "guest2@majestic-escape-dev.test", dob: "1990-01-01",
  });
  assert.equal(signup.status, 200, signup.text);
  assert.equal((await User().findOne({ email: "guest2@majestic-escape-dev.test" }).lean()).otp.value, "246810");

  setEnv(undefined, undefined); // live: never set
  assert.equal((await post("/login/request-otp", { email: host.email })).status, 429); // one a minute per email
  const other = await h.makeUser({ email: "other@majestic-escape-dev.test", isVerified: true });
  assert.equal((await post("/login/request-otp", { email: other.email })).status, 200);
  assert.notEqual((await User().findById(other._id).lean()).otp.value, "246810");
});
