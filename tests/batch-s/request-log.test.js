// The API request log (middleware/requestLog.js + services/opsLog.js): what is
// kept, what is NEVER stored (bodies, query strings, tokens, raw ids), and the
// limits that keep it from costing money (sampling, daily budgets, a per-IP cap,
// a bounded buffer, batched writes) or breaking a request. Node's test runner +
// in-memory replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const ApiRequestLog = () => require("../../models/ApiRequestLog");
const opsLog = () => require("../../services/opsLog");

let AT, GT, ADMIN, SEQ = 0;

const rows = async () => {
  await opsLog().flush();
  return ApiRequestLog().find().sort({ at: 1, _id: 1 }).lean();
};
async function call(method, path, { token, body, ip, headers = {}, raw } = {}) {
  const res = await fetch(`${h.baseUrl()}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(ip ? { "x-forwarded-for": ip } : {}), ...headers },
    body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}
const uniqueIp = () => `198.51.100.${(++SEQ % 250) + 1}`;
function config(vars) {
  Object.assign(process.env, { REQUEST_LOG: "on", REQUEST_LOG_SAMPLE: "1", REQUEST_LOG_SLOW_MS: "100000", REQUEST_LOG_DAILY_MAX: "4000", REQUEST_LOG_PER_IP_PER_MINUTE: "1000", REQUEST_LOG_FLUSH_MS: "5000", ...vars });
  opsLog().__resetConfig();
}

test.before(async () => {
  await h.start();
  ADMIN = await h.makeAdmin();
  AT = h.adminToken(ADMIN);
  GT = h.userToken(await h.makeUser());
});
test.after(async () => {
  config({ REQUEST_LOG: "off" });
  await h.stop();
});
test.beforeEach(async () => {
  await opsLog().flush();
  await ApiRequestLog().deleteMany({});
  opsLog().__resetBudgets();
  config({});
});

test("maskIp keeps IPv4, unwraps IPv4-mapped IPv6 and keeps only the /64 of an IPv6 address", () => {
  const { maskIp } = opsLog();
  assert.equal(maskIp("203.0.113.9"), "203.0.113.9");
  assert.equal(maskIp("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(maskIp("2001:db8:abcd:12:aaaa:bbbb:cccc:dddd"), "2001:db8:abcd:12::/64");
  assert.equal(maskIp("2001:DB8::1"), "2001:db8:0:0::/64");
  assert.equal(maskIp("::1"), "0:0:0:0::/64");
  assert.equal(maskIp(undefined), undefined);
});

test("normalizePath: ids, tokens and addresses become placeholders, the query string is dropped, the result is bounded", () => {
  const { normalizePath } = opsLog();
  assert.equal(normalizePath("/api/v1/guests/ban/64b000000000000000000003?token=SECRET&x=1"), "/api/v1/guests/ban/:id");
  assert.equal(normalizePath("/api/v1/x/123e4567-e89b-12d3-a456-426614174000/y"), "/api/v1/x/:id/y");
  assert.equal(normalizePath("/api/v1/verify/aGVsbG8gd29ybGQgdGhpcyBpcyBhIHRva2Vu"), "/api/v1/verify/:token");
  assert.equal(normalizePath("/api/v1/user/someone@example.com"), "/api/v1/user/:email");
  assert.equal(normalizePath("/api/v1/orders/987654321"), "/api/v1/orders/:n");
  const jwtLike = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiI2NGIwMDAwMDAwMDAwMDAwMDAwMDAwMDMifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
  assert.equal(normalizePath(`/api/v1/verify/${jwtLike}`), "/api/v1/verify/:long", "a JWT in a mistyped URL is never stored");
  assert.equal(normalizePath(`/api/v1/x/${"abcdefghij".repeat(4)}`), "/api/v1/x/:long", "a long all-letter token too");
  assert.equal(normalizePath("/api/v1/places/goa-north-beach-villas"), "/api/v1/places/goa-north-beach-villas", "an ordinary slug stays readable");
  assert.equal(normalizePath("/wp-login.php\r\nInjected: 1"), "/wp-login.php Injected: 1");
  assert.ok(normalizePath(`/${"a/".repeat(200)}`).length <= 120);
});

test("a failed write is recorded with its route pattern; the query string, the body and the token are never stored", async () => {
  const ip = uniqueIp();
  const r = await call("PATCH", "/admin/email-control?secret=QUERYSECRET", { token: AT, ip, body: { enabled: "not-a-boolean", leak: "BODYSECRET" } });
  assert.equal(r.status, 400);
  const [row] = await rows();
  assert.equal(row.method, "PATCH");
  assert.equal(row.route, "/api/v1/admin/email-control");
  assert.equal(row.status, 400);
  assert.equal(row.code, "INVALID_FIELDS");
  assert.equal(row.actorKind, "admin");
  assert.equal(row.actorId, String(ADMIN._id));
  assert.equal(row.ip, ip);
  assert.equal(row.internal, false);
  assert.ok(row.ms >= 0 && row.at instanceof Date);
  const text = JSON.stringify(row);
  for (const secret of ["QUERYSECRET", "BODYSECRET", AT.slice(0, 40), "not-a-boolean"]) assert.ok(!text.includes(secret), `the row must not hold "${secret}"`);
});

test("a parameter route is logged by its pattern, not by the id in the URL", async () => {
  await call("GET", "/site/admin/hero/ops/SOMEOPID123", { token: AT, ip: uniqueIp() });
  const [row] = await rows();
  assert.equal(row.route, "/api/v1/site/admin/hero/ops/:opId");
  assert.ok(!JSON.stringify(row).includes("SOMEOPID123"));
});

test("an unmatched URL (a bot probe) is logged by its sanitized path", async () => {
  await call("GET", "/wp-admin/setup-config.php?x=1", { ip: uniqueIp() });
  await call("GET", "/nothing/64b000000000000000000003/here", { ip: uniqueIp() });
  const all = await rows();
  assert.deepEqual(all.map((r) => [r.status, r.route]), [[404, "/api/v1/wp-admin/setup-config.php"], [404, "/api/v1/nothing/:id/here"]]);
});

test("who called: anonymous, user and admin; loopback callers are marked internal", async () => {
  await call("GET", "/site/sections", { ip: uniqueIp() });
  await call("GET", "/site/admin/sections", { token: GT, ip: uniqueIp() }); // 403
  await call("GET", "/site/admin/sections", { token: AT }); // loopback, no forwarded address
  const all = await rows();
  assert.deepEqual(all.map((r) => [r.status, r.actorKind, r.internal]), [[200, "anonymous", false], [403, "user", false], [200, "admin", true]]);
});

test("successful reads are sampled: none at 0%, all at 100%; errors and writes are kept at 0%", async () => {
  config({ REQUEST_LOG_SAMPLE: "0" });
  for (let i = 0; i < 5; i++) await call("GET", "/site/sections", { ip: uniqueIp() });
  assert.equal((await rows()).length, 0, "successful reads are dropped at 0%");
  await call("GET", "/nothing-here", { ip: uniqueIp() }); // 404 is kept: it is evidence of probing
  await call("PATCH", "/admin/email-control", { token: AT, ip: uniqueIp(), body: { enabled: false } }); // a write that succeeded
  await call("POST", "/login/request-otp", { ip: uniqueIp(), body: { email: "x" } }); // 404 invalid email
  const kept = await rows();
  assert.deepEqual(kept.map((r) => `${r.method} ${r.status}`), ["GET 404", "PATCH 200", "POST 404"]);
  config({ REQUEST_LOG_SAMPLE: "1" });
  await call("GET", "/site/sections", { ip: uniqueIp() });
  assert.equal((await rows()).length, 4);
});

test("a server error is always kept (malformed JSON answers 500), whatever the sample rate", async () => {
  config({ REQUEST_LOG_SAMPLE: "0" });
  const r = await call("POST", "/login/request-otp", { ip: uniqueIp(), raw: "{bad json" });
  assert.equal(r.status, 500);
  const [row] = await rows();
  assert.equal(row.status, 500);
});

test("slow requests are kept even when they succeed", async () => {
  config({ REQUEST_LOG_SAMPLE: "0", REQUEST_LOG_SLOW_MS: "0" });
  await call("GET", "/site/sections", { ip: uniqueIp() });
  assert.equal((await rows()).length, 1);
});

test("preflight requests and the root health check are never logged", async () => {
  await call("OPTIONS", "/site/sections", { ip: uniqueIp(), headers: { origin: "http://localhost:3000" } });
  const res = await fetch(`${h.baseUrl().replace("/api/v1", "")}/`);
  assert.equal(res.status, 200);
  assert.equal((await rows()).length, 0);
});

test("the switch REQUEST_LOG=off records nothing", async () => {
  config({ REQUEST_LOG: "off" });
  await call("GET", "/nothing-here", { ip: uniqueIp() });
  assert.equal((await rows()).length, 0);
});

test("the daily budget caps what one server writes, and a flood cannot use up the room kept for server errors", async () => {
  config({ REQUEST_LOG_DAILY_MAX: "10", REQUEST_LOG_PER_IP_PER_MINUTE: "1000" }); // 4 critical (5xx, slow), 4 normal (4xx, writes), 2 low (404, 429, sampled reads)
  for (let i = 0; i < 30; i++) await call("GET", "/flood-a-404", { ip: uniqueIp() }); // low
  for (let i = 0; i < 30; i++) await call("PATCH", "/admin/email-control", { token: AT, ip: uniqueIp(), body: { enabled: "x" } }); // normal (400)
  await call("POST", "/login/request-otp", { ip: uniqueIp(), raw: "{bad json" }); // critical, still has its room
  const all = await rows();
  assert.ok(all.length <= 10, `at most the daily budget, got ${all.length}`);
  assert.equal(all.filter((r) => r.status === 404).length, 2, "low share");
  assert.equal(all.filter((r) => r.status === 400).length, 4, "normal share");
  assert.equal(all.filter((r) => r.status === 500).length, 1, "the server error was still recorded");
});

test("one client address cannot write more than its share per minute (server errors excepted)", async () => {
  config({ REQUEST_LOG_PER_IP_PER_MINUTE: "5" });
  const ip = uniqueIp();
  for (let i = 0; i < 30; i++) await call("GET", "/probe-me", { ip });
  assert.equal((await rows()).filter((r) => r.status === 404).length, 5);
  for (let i = 0; i < 3; i++) await call("POST", "/login/request-otp", { ip, raw: "{bad json" });
  assert.equal((await rows()).filter((r) => r.status === 500).length, 3, "errors on the server are not rationed per client");
});

test("rows are written in batches, and the buffer is bounded", async () => {
  const coll = ApiRequestLog().collection;
  const real = coll.insertMany;
  let batches = 0;
  coll.insertMany = async (docs, ...rest) => {
    batches += 1;
    return real.call(coll, docs, ...rest);
  };
  try {
    config({ REQUEST_LOG_FLUSH_MS: "60000" });
    for (let i = 0; i < 12; i++) await call("GET", "/batch-probe", { ip: uniqueIp() });
    assert.equal(batches, 0, "nothing is written per request");
    await opsLog().flush();
    assert.equal(batches, 1, "one write for the whole batch");
    assert.equal(await ApiRequestLog().countDocuments(), 12);
  } finally {
    coll.insertMany = real;
  }
  assert.equal(opsLog().BUFFER_MAX, 500);
});

test("a failing database never fails or slows a request, and nothing is retried forever", async () => {
  const coll = ApiRequestLog().collection;
  const real = coll.insertMany;
  coll.insertMany = async () => {
    throw new Error("disk full");
  };
  try {
    const r = await call("GET", "/still-works", { ip: uniqueIp() });
    assert.equal(r.status, 404);
    await opsLog().flush();
  } finally {
    coll.insertMany = real;
  }
  await call("GET", "/works-again", { ip: uniqueIp() });
  assert.equal((await rows()).length, 1, "the failed batch was dropped, the next one is written");
});

test("a bug inside the logger cannot change a response", async () => {
  const real = opsLog().logRequest;
  opsLog().logRequest = () => {
    throw new Error("logger bug");
  };
  try {
    const r = await call("GET", "/site/sections", { ip: uniqueIp() });
    assert.equal(r.status, 200);
    assert.match(r.text, /experiences/);
  } finally {
    opsLog().logRequest = real;
  }
});
