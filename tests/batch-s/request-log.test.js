// The API request log (middleware/requestLog.js + services/opsLog.js): what is
// kept (everything an admin needs to see what was asked, from where, how and what
// came back), what is NEVER stored (tokens, passwords, sign-in codes, card and bank
// numbers: services/logCapture.js has its own tests), and the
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
  Object.assign(process.env, { REQUEST_LOG: "on", REQUEST_LOG_SAMPLE: "1", REQUEST_LOG_SLOW_MS: "100000", REQUEST_LOG_DAILY_MAX: "4000", REQUEST_LOG_DAILY_BYTES: "5000000", REQUEST_LOG_PER_IP_PER_MINUTE: "1000", REQUEST_LOG_FLUSH_MS: "5000", ...vars });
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

test("a failed write keeps what was asked, where from, how and what came back; every secret is hidden", async () => {
  const ip = uniqueIp();
  const r = await call("PATCH", "/admin/email-control?secret=QUERYSECRET&page=2", {
    token: AT,
    ip,
    headers: { "accept-language": "en-IN,en;q=0.9", origin: "https://admin.example.test", referer: "https://admin.example.test/dashboard/settings?tab=1", cookie: "sid=COOKIESECRET", "x-api-key": "APIKEYSECRET", "cf-ipcountry": "IN", "cf-ray": "8abc123-BOM", "user-agent": "Mozilla/5.0 (Linux; Android 14) " + "Chrome/126 ".repeat(15) },
    body: { enabled: "not-a-boolean", note: "BODYVALUE", password: "BODYPASSWORD", nested: { refreshToken: "BODYTOKEN" } },
  });
  assert.equal(r.status, 400);
  const [row] = await rows();
  assert.equal(row.method, "PATCH");
  assert.equal(row.route, "/api/v1/admin/email-control");
  assert.equal(row.path, "/api/v1/admin/email-control", "the path as it was asked for");
  assert.deepEqual(row.query, { secret: "[hidden]", page: "2" });
  assert.equal(row.status, 400);
  assert.equal(row.code, "INVALID_FIELDS");
  assert.ok(row.message && row.message.length <= 300, "what the server answered, in words");
  assert.equal(row.reply.code, "INVALID_FIELDS");
  assert.equal(row.reply.success, false);
  assert.equal(row.actorKind, "admin");
  assert.equal(row.actorId, String(ADMIN._id));
  assert.equal(row.ip, ip);
  assert.equal(row.internal, false);
  assert.equal(row.country, "IN");
  assert.equal(row.ray, "8abc123-BOM");
  assert.match(row.host, /^(127\.0\.0\.1|localhost)/);
  assert.ok(row.ua.length > 120 && row.ua.length <= 300, "the whole user agent, up to 300 characters");
  assert.equal(row.headers["accept-language"], "en-IN,en;q=0.9");
  assert.equal(row.headers.origin, "https://admin.example.test");
  assert.equal(row.headers.referer, "https://admin.example.test/dashboard/settings", "the page, never its query string");
  assert.match(row.headers["content-type"], /application\/json/);
  assert.ok(row.reqBytes > 0 && row.resBytes > 0);
  assert.deepEqual({ enabled: row.body.enabled, note: row.body.note, password: row.body.password, token: row.body.nested.refreshToken }, { enabled: "not-a-boolean", note: "BODYVALUE", password: "[hidden]", token: "[hidden]" });
  assert.match(row.rid, /^[0-9a-f]{16}$/);
  assert.equal(r.headers.get("x-request-id"), row.rid, "the client can quote the id the log holds");
  assert.ok(row.server && row.server.length <= 40);
  assert.ok(row.ms >= 0 && row.at instanceof Date);
  const text = JSON.stringify(row);
  for (const secret of ["QUERYSECRET", "BODYPASSWORD", "BODYTOKEN", "COOKIESECRET", "APIKEYSECRET", AT.slice(0, 40)]) assert.ok(!text.includes(secret), `the row must not hold "${secret}"`);
  assert.equal(row.headers.cookie, undefined);
  assert.equal(row.headers["x-api-key"], undefined);
  assert.equal(row.headers.authorization, undefined);
});

test("a sign-in route keeps who tried (the email) and never a code or free text", async () => {
  await call("POST", "/login/request-otp", { ip: uniqueIp(), body: { email: "someone@example.test", otp: "123456", password: "pw", note: "free text" } });
  const [row] = await rows();
  assert.equal(row.bodyHidden, true);
  assert.deepEqual(row.body, { email: "someone@example.test", otp: "[hidden]", password: "[hidden]", note: "[hidden]" });
});

test("a successful request keeps no reply (the data is not the log's business) and a read keeps no body", async () => {
  await call("GET", "/site/sections", { ip: uniqueIp() });
  const [row] = await rows();
  assert.equal(row.status, 200);
  assert.equal(row.reply, undefined);
  assert.equal(row.body, undefined);
  assert.equal(row.message, undefined);
});

test("a server error keeps the error that caused it", async () => {
  const r = await call("POST", "/login/request-otp", { ip: uniqueIp(), raw: "{bad json" });
  assert.equal(r.status, 500);
  const [row] = await rows();
  assert.equal(row.err.name, "SyntaxError");
  assert.match(row.err.message, /JSON/);
  assert.ok(Array.isArray(row.err.stack) && row.err.stack.length > 0 && row.err.stack.length <= 7);
  assert.ok(row.err.stack.every((l) => l.length <= 160));
});

test("the heavy part of a row (path, query, body, headers) is only built for a row that is kept", async () => {
  config({ REQUEST_LOG_SAMPLE: "0" });
  let built = 0;
  opsLog().logRequest({ method: "GET", route: "/x", status: 200, ms: 1, ip: uniqueIp(), detail: () => { built += 1; return { path: "/x" }; } });
  assert.equal(built, 0, "a sampled-out read costs nothing");
  opsLog().logRequest({ method: "GET", route: "/x", status: 500, ms: 1, ip: uniqueIp(), detail: () => { built += 1; return { path: "/x" }; } });
  assert.equal(built, 1);
  assert.equal((await rows())[0].path, "/x");
});

test("a daily byte budget keeps a flood of large rows from filling the free database", async () => {
  config({ REQUEST_LOG_DAILY_BYTES: "3000" });
  const big = { path: "/x", body: { text: "y".repeat(1400) }, reply: { m: "z".repeat(500) } };
  for (let i = 0; i < 10; i++) opsLog().logRequest({ method: "POST", route: "/x", status: 400, ms: 1, ip: uniqueIp(), detail: () => big });
  const all = await rows();
  const bytes = all.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0);
  assert.ok(all.length >= 2 && all.length < 10, `some rows kept, the flood cut (${all.length})`);
  assert.ok(bytes <= 3000 + 800, `about the budget (${bytes} bytes)`);
  assert.ok(all.some((r) => r.body === undefined), "once the room runs short, the heavy fields go before the row does");
});

test("a parameter route is logged by its pattern, and its real path next to it", async () => {
  await call("GET", "/site/admin/hero/ops/SOMEOPID123", { token: AT, ip: uniqueIp() });
  const [row] = await rows();
  assert.equal(row.route, "/api/v1/site/admin/hero/ops/:opId");
  assert.equal(row.path, "/api/v1/site/admin/hero/ops/SOMEOPID123", "the real id is in the path, so an admin can see which record it was");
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

test("what the server answered or threw is cleaned like the rest: a message that echoes a secret never keeps it", async () => {
  opsLog().logRequest({
    method: "POST", route: "/x", status: 500, ms: 1, ip: uniqueIp(),
    detail: () => ({ message: "Invalid code. Your OTP is 482913, card 4111 1111 1111 1111, Bearer abcdef1234567890XYZ", err: { name: "E", message: "E11000 duplicate key; token: eyJhbGciOiJIUzI1NiJ9.eyJhIjoiYiJ9.c2lnbmF0dXJl", stack: ["at x (./a.js:1:1)"] } }),
  });
  const [row] = await rows();
  assert.ok(!/482913|4111|abcdef1234567890XYZ/.test(row.message), row.message);
  assert.ok(row.message.includes("OTP is [hidden]"), row.message);
  assert.ok(!/eyJ/.test(row.err.message), row.err.message);
  assert.equal(row.err.stack[0], "at x (./a.js:1:1)");
});
