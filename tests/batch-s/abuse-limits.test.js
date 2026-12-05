// Bot / abuse limits (utils/rateLimit.js): sign-in codes per email and per
// client IP, verify attempts, the newsletter, the per-IP backstop, the
// /properties/static page size, the internal-caller exemption and
// RATE_LIMIT_ALLOW_IPS.
//
// Client addresses come from X-Forwarded-For: the test client connects over
// loopback, which `trust proxy` trusts exactly like Caddy on the servers.
// Set before the app loads (the allow-list is parsed once at start); every
// code mail is skipped (EMAIL_ALLOWLIST set but empty), none leaves the test.
process.env.EMAIL_ALLOWLIST = "";
process.env.RATE_LIMIT_ALLOW_IPS = " 198.51.100.200, 2001:db8:abcd::/48,203.0.113.0/28, not-an-ip, 10.0.0.0/99, 300.1.1.1, ";

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const mongoose = require("mongoose");
const h = require("./setup");

const User = () => require("../../models/User");
const ListingProperty = () => require("../../models/ListingProperty");

const startupErrors = [];

async function call(method, p, { ip, token, body, headers = {}, base = h.baseUrl() } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(ip ? { "x-forwarded-for": ip } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), json, text };
}
const sendCode = (email, ip, base) => call("POST", "/login/request-otp", { ip, base, body: { email } });

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function captureErrors() {
  const lines = [];
  const original = console.error;
  console.error = (...args) => {
    lines.push(args.map((a) => (a && a.message) || String(a)).join(" "));
    original(...args);
  };
  return { lines, restore: () => (console.error = original) };
}

test.before(async () => {
  const c = captureErrors();
  try {
    await h.start();
  } finally {
    c.restore();
  }
  startupErrors.push(...c.lines);
  const host = await h.makeUser({ role: "host", email: "limits-host@example.test" });
  await h.makeListing(host, { title: "Limits Villa A", address: { city: "Panaji", state: "Goa" } });
});
test.after(async () => h.stop());

// ---------------------------------------------------------------------------
test("login codes: one a minute per email, then 5 an hour and 10 a day; refused with 429 + Retry-After in the controller's shape", async () => {
  const U = await h.makeUser({ email: "limits-a@example.test", isVerified: true });
  const ip = "198.51.100.11";
  assert.equal((await sendCode(U.email, ip)).status, 200);

  const again = await sendCode("Limits-A@Example.Test", ip); // the same mailbox, other letters
  assert.equal(again.status, 429, again.text);
  assert.equal(again.json.message, "Please wait a minute before asking for another code.");
  assert.equal(again.json.requestType, "LOGIN_OTP_REQUEST");
  assert.equal(again.json.success, false);
  assert.equal(again.json.statusCode, 429);
  assert.ok(again.json.code);
  const wait = Number(again.headers["retry-after"]);
  assert.ok(wait >= 1 && wait <= 60, `Retry-After ${again.headers["retry-after"]}`);

  await withEnv({ OTP_EMAIL_PER_MINUTE: "0" }, async () => {
    for (let i = 2; i <= 5; i++) assert.equal((await sendCode(U.email, ip)).status, 200, `send ${i} within the hour`);
    const sixth = await sendCode(U.email, ip);
    assert.equal(sixth.status, 429);
    assert.equal(sixth.json.message, "Too many codes requested. Please try again later.");
    const w = Number(sixth.headers["retry-after"]);
    assert.ok(w > 60 && w <= 3600, `hourly Retry-After ${w}`);
    await withEnv({ OTP_EMAIL_PER_HOUR: "0" }, async () => {
      for (let i = 6; i <= 10; i++) assert.equal((await sendCode(U.email, ip)).status, 200, `send ${i} within the day`);
      const eleventh = await sendCode(U.email, ip);
      assert.equal(eleventh.status, 429);
      assert.equal(eleventh.json.message, "Too many codes requested. Please try again later.");
      assert.ok(Number(eleventh.headers["retry-after"]) > 3600, "daily window");
    });
  });
});

test("login codes: requests that would not send (bad address, unknown or unverified user) are never counted", async () => {
  const ip = "198.51.100.12";
  for (let i = 0; i < 35; i++) {
    const r = await sendCode(i % 2 ? `nobody-${i}@example.test` : "not-an-email", ip);
    assert.ok([403, 404].includes(r.status), `${r.status} ${r.text}`);
  }
  const unverified = await h.makeUser({ email: "limits-unverified@example.test" });
  for (let i = 0; i < 3; i++) assert.equal((await sendCode(unverified.email, ip)).status, 403);
  const U = await h.makeUser({ email: "limits-b@example.test", isVerified: true });
  assert.equal((await sendCode(U.email, ip)).status, 200, "35 refusals did not use the address's 30 an hour");
});

test("codes per client IP: 30 an hour across login, registration and admin sign-in; a refused registration creates nothing", async () => {
  const ip = "198.51.100.13";
  for (let i = 0; i < 30; i++) {
    const u = await h.makeUser({ email: `limits-ip-${i}@example.test`, isVerified: true });
    assert.equal((await sendCode(u.email, ip)).status, 200, `send ${i + 1}`);
  }
  const extra = await h.makeUser({ email: "limits-ip-extra@example.test", isVerified: true });
  const login = await sendCode(extra.email, ip);
  assert.equal(login.status, 429);
  assert.equal(login.json.message, "Too many codes requested. Please try again later.");
  assert.ok(Number(login.headers["retry-after"]) > 0);

  const admin = await h.makeAdmin({ email: "limits-admin@example.test", isVerified: true });
  const a = await call("POST", "/admin/request-otp", { ip, body: { email: admin.email } });
  assert.equal(a.status, 429, a.text);
  assert.equal(a.json.requestType, "LOGIN_OTP_REQUEST");

  const reg = await call("POST", "/register/request-otp", { ip, body: { firstName: "Reg", lastName: "Limit", phoneNumber: "9111111111", email: "limits-reg@example.test", dob: "1990-01-01" } });
  assert.equal(reg.status, 429, reg.text);
  assert.equal(reg.json.requestType, "REGISTRATION_OTP_REQUEST");
  assert.equal(await User().countDocuments({ email: "limits-reg@example.test" }), 0, "no user is created for a refused code");

  // another address is not affected
  assert.equal((await sendCode(extra.email, "198.51.100.14")).status, 200);
});

test("registration send and resend share the per-email minute", async () => {
  const ip = "198.51.100.15";
  const body = { firstName: "Reggie", lastName: "Limit", phoneNumber: "9111111112", email: "limits-reg2@example.test", dob: "1990-01-01" };
  assert.equal((await call("POST", "/register/request-otp", { ip, body })).status, 200);
  const resend = await call("POST", "/register/request-otp", { ip, body });
  assert.equal(resend.status, 429, resend.text);
  assert.equal(resend.json.message, "Please wait a minute before asking for another code.");
  // a form error is answered as before
  const bad = await call("POST", "/register/request-otp", { ip: "198.51.100.16", body: { ...body, email: "limits-reg3@example.test", phoneNumber: "9111111113", firstName: "call me 9876543210" } });
  assert.equal(bad.status, 422);
});

test("verify attempts: 60 an hour per client IP across login, registration and admin", async () => {
  const ip = "198.51.100.17";
  const paths = ["/login/verify-otp", "/register/verify-otp", "/admin/verify-otp"];
  for (let i = 0; i < 60; i++) {
    const r = await call("POST", paths[i % 3], { ip, body: { email: `ghost-${i}@example.test`, otp: "123456" } });
    assert.notEqual(r.status, 429, `attempt ${i + 1}`);
  }
  for (const p of paths) {
    const r = await call("POST", p, { ip, body: { email: "ghost-x@example.test", otp: "123456" } });
    assert.equal(r.status, 429, `${p}: ${r.text}`);
    assert.equal(r.json.requestType, p.startsWith("/register") ? "REGISTRATION_OTP_VERIFICATION" : "LOGIN_OTP_VERIFICATION");
    assert.equal(r.json.error, true);
    assert.equal(r.json.success, false);
    assert.ok(Number(r.headers["retry-after"]) > 0);
  }
  assert.notEqual((await call("POST", paths[0], { ip: "198.51.100.18", body: { email: "ghost-y@example.test", otp: "123456" } })).status, 429);
});

test("internal callers (loopback, the private network) are never limited", async () => {
  const U = await h.makeUser({ email: "limits-internal@example.test", isVerified: true });
  for (let i = 0; i < 4; i++) assert.equal((await sendCode(U.email)).status, 200, "loopback (site SSR, widget server, cron)");
  for (const ip of ["10.20.1.5", "172.16.3.4", "192.168.1.9", "fd12::5", "127.0.0.1"]) {
    assert.equal((await sendCode(U.email, ip)).status, 200, ip);
  }
  for (let i = 0; i < 70; i++) assert.notEqual((await call("POST", "/login/verify-otp", { ip: "10.20.1.6", body: { email: "ghost@example.test", otp: "1" } })).status, 429);
  for (let i = 0; i < 14; i++) {
    const batch = await Promise.all(Array.from({ length: 50 }, () => call("GET", "/nope", { ip: "10.20.1.7" })));
    assert.ok(batch.every((r) => r.status === 404), "the backstop exempts the private network");
  }
});

test("two app instances on one database share the counts", async () => {
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const child = spawn(process.execPath, ["-e", "require('./index.js')"], {
    cwd: path.join(__dirname, "..", ".."),
    env: { ...process.env, PORT: String(port), LISTEN_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const other = `http://127.0.0.1:${port}/api/v1`;
  try {
    for (let i = 0; ; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break;
      } catch {
        /* not listening yet */
      }
      if (i > 300) throw new Error(`second instance did not start:\n${output.slice(-2000)}`);
      await h.sleep(100);
    }
    const ip = "198.51.100.19";
    const A = await h.makeUser({ email: "limits-shared-a@example.test", isVerified: true });
    const B = await h.makeUser({ email: "limits-shared-b@example.test", isVerified: true });
    assert.equal((await sendCode(A.email, ip)).status, 200, "instance 1");
    assert.equal((await sendCode(A.email, ip, other)).status, 429, "instance 2 sees instance 1's send");
    assert.equal((await sendCode(B.email, ip, other)).status, 200, "instance 2");
    assert.equal((await sendCode(B.email, ip)).status, 429, "instance 1 sees instance 2's send");
  } finally {
    child.kill();
  }
});

test("a MongoDB error lets requests through (logged once) and the limits return with the database", async () => {
  const db = mongoose.connection.db;
  const U = await h.makeUser({ email: "limits-failopen@example.test", isVerified: true });
  const ip = "198.51.100.20";
  await db.command({ collMod: "rate_limits", validator: { $expr: { $eq: [1, 0] } } });
  const c = captureErrors();
  try {
    for (let i = 0; i < 3; i++) assert.equal((await sendCode(U.email, ip)).status, 200, `send ${i + 1} while the limiter cannot write`);
    assert.notEqual((await call("POST", "/newsletter", { ip, body: { email: "failopen-news@example.test" } })).status, 429);
  } finally {
    c.restore();
    await db.command({ collMod: "rate_limits", validator: {} });
  }
  assert.equal(c.lines.filter((l) => l.includes("[rate-limit]")).length, 1, c.lines.join("\n"));
  assert.equal((await sendCode(U.email, ip)).status, 200);
  assert.equal((await sendCode(U.email, ip)).status, 429, "counting again");
});

test("newsletter: bulk import is admin-only; public sign-up is 5 an hour per client IP", async () => {
  const body = { emails: ["bulk-1@example.test", "bulk-2@example.test"] };
  assert.equal((await call("POST", "/newsletter/bulk", { body })).status, 401);
  const guest = await h.makeUser({ email: "limits-guest@example.test" });
  assert.equal((await call("POST", "/newsletter/bulk", { body, token: h.userToken(guest) })).status, 403);
  const admin = await h.makeAdmin({ email: "limits-news-admin@example.test" });
  const ok = await call("POST", "/newsletter/bulk", { body, token: h.adminToken(admin) });
  assert.equal(ok.status, 201, ok.text);

  const ip = "198.51.100.21";
  for (let i = 0; i < 5; i++) assert.equal((await call("POST", "/newsletter", { ip, body: { email: `news-${i}@example.test` } })).status, 201);
  const sixth = await call("POST", "/newsletter", { ip, body: { email: "news-6@example.test" } });
  assert.equal(sixth.status, 429);
  assert.match(sixth.json.message, /try again later/i);
  assert.ok(Number(sixth.headers["retry-after"]) > 0);
  assert.equal((await call("POST", "/newsletter", { ip: "198.51.100.22", body: { email: "news-7@example.test" } })).status, 201);
});

test("/properties/static?limit is clamped to 100", async () => {
  const r = await call("GET", "/properties/static?limit=100000");
  assert.equal(r.status, 200);
  assert.equal(r.json.resultsPerPage, 100);
  assert.equal((await call("GET", "/properties/static")).json.resultsPerPage, 30, "default unchanged");
});

test("backstop: 600 requests a minute per client IP on every route, 120 on search / places / check-dates; then 429 + Retry-After", async () => {
  const ip = "198.51.100.30";
  for (let i = 0; i < 12; i++) {
    const batch = await Promise.all(Array.from({ length: 50 }, () => call("GET", "/nope", { ip })));
    assert.ok(batch.every((r) => r.status === 404), `batch ${i + 1}`);
  }
  const over = await call("GET", "/nope", { ip });
  assert.equal(over.status, 429);
  assert.equal(over.json.success, false);
  const wait = Number(over.headers["retry-after"]);
  assert.ok(wait >= 1 && wait <= 60, `Retry-After ${over.headers["retry-after"]}`);
  assert.equal((await call("GET", "/nope", { ip: "198.51.100.31" })).status, 404, "per client IP");

  const L = await ListingProperty().findOne({ title: "Limits Villa A" }).lean();
  const searcher = "198.51.100.32";
  for (let i = 0; i < 120; i++) assert.equal((await call("GET", "/places/index", { ip: searcher })).status, 200, `search ${i + 1}`);
  for (const url of ["/places/index", "/properties/search-properties?location=Panaji", `/booking/check-dates/${L._id}`, "/PLACES/stays?q=abc"]) {
    const r = await call("GET", url, { ip: searcher });
    assert.equal(r.status, 429, url);
    assert.ok(Number(r.headers["retry-after"]) > 0);
  }
  assert.equal((await call("GET", "/properties/front/dynamic", { ip: searcher })).status, 200, "other routes keep the general limit");
});

test("RATE_LIMIT_ALLOW_IPS: listed addresses pass every limit, others are still limited, invalid entries are ignored and logged", async () => {
  for (const bad of ["not-an-ip", "10.0.0.0/99", "300.1.1.1"]) {
    assert.ok(startupErrors.some((l) => l.includes("RATE_LIMIT_ALLOW_IPS") && l.includes(bad)), `logged: ${bad}\n${startupErrors.join("\n")}`);
  }
  const U = await h.makeUser({ email: "limits-allow@example.test", isVerified: true });
  for (const ip of ["203.0.113.5", "198.51.100.200", "2001:db8:abcd::7"]) {
    for (let i = 0; i < 3; i++) assert.equal((await sendCode(U.email, ip)).status, 200, `${ip} send ${i + 1}`);
  }
  const ip = "203.0.113.6";
  for (let i = 0; i < 65; i++) assert.notEqual((await call("POST", "/login/verify-otp", { ip, body: { email: "ghost@example.test", otp: "123456" } })).status, 429);
  for (let i = 0; i < 7; i++) assert.equal((await call("POST", "/newsletter", { ip, body: { email: `allow-news-${i}@example.test` } })).status, 201);
  for (let i = 0; i < 13; i++) {
    const batch = await Promise.all(Array.from({ length: 50 }, () => call("GET", "/nope", { ip })));
    assert.ok(batch.every((r) => r.status === 404), `batch ${i + 1}`);
  }
  for (let i = 0; i < 125; i++) assert.equal((await call("GET", "/places/index", { ip })).status, 200, `search ${i + 1}`);
  // outside the /28, not listed: limited as usual
  assert.equal((await sendCode(U.email, "203.0.113.20")).status, 200);
  assert.equal((await sendCode(U.email, "203.0.113.20")).status, 429);
});
