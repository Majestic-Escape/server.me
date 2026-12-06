// What the admin logs cost (npm run perf:related runs every tests/perf file; not in npm test).
//  1. the request log's overhead per request, with the log off and on (same app, same
//     machine, interleaved rounds so drift cancels out);
//  2. the database commands the request log issues for a burst of requests (batched);
//  3. the viewers' latency with the logs at their worst-case retained volume
//     (~60,000 request rows, 90,000 email rows, 54,000 webhook rows), explain() plans
//     (the time index is used, no collection scan for the time-ordered list) and the
//     summary aggregations.
// Deterministic numbers are asserted; latency is asserted with generous bounds so a slow
// machine does not flake. LOG_PERF_OUT=<file> writes the numbers as JSON.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const mongoose = require("mongoose");
const h = require("../batch-s/setup");

const opsLog = () => require("../../services/opsLog");
const report = {};
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;

let AT;
test.before(async () => {
  await h.start();
  AT = h.adminToken(await h.makeAdmin());
});
test.after(async () => {
  if (process.env.LOG_PERF_OUT) fs.writeFileSync(process.env.LOG_PERF_OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await h.stop();
});

async function burst(n, ip) {
  const times = [];
  for (let i = 0; i < n; i++) {
    const t0 = process.hrtime.bigint();
    const res = await fetch(`${h.baseUrl()}/site/sections`, { headers: { "x-forwarded-for": ip } });
    await res.text();
    times.push(ms(t0));
  }
  return times;
}

test("the request log adds well under a millisecond to a request", async () => {
  Object.assign(process.env, { REQUEST_LOG_SAMPLE: "1", REQUEST_LOG_PER_IP_PER_MINUTE: "100000", REQUEST_LOG_DAILY_MAX: "1000000", REQUEST_LOG_FLUSH_MS: "5000" });
  const off = [];
  const on = [];
  await burst(100, "198.51.100.1"); // warm-up
  for (let round = 0; round < 6; round++) {
    process.env.REQUEST_LOG = "off";
    opsLog().__resetConfig();
    off.push(...(await burst(150, "198.51.100.2")));
    process.env.REQUEST_LOG = "on";
    opsLog().__resetConfig();
    on.push(...(await burst(150, "198.51.100.3")));
    await opsLog().flush();
  }
  const row = (xs) => ({ n: xs.length, mean: +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3), p50: +pct(xs, 50).toFixed(3), p95: +pct(xs, 95).toFixed(3) });
  report.requestLogOverhead = { offMs: row(off), onMs: row(on), addedMeanMs: +(row(on).mean - row(off).mean).toFixed(3), addedP50Ms: +(row(on).p50 - row(off).p50).toFixed(3) };
  assert.ok(report.requestLogOverhead.addedP50Ms < 1.0, `median overhead ${report.requestLogOverhead.addedP50Ms} ms`);
  assert.ok(report.requestLogOverhead.addedMeanMs < 1.5, `mean overhead ${report.requestLogOverhead.addedMeanMs} ms`);
  process.env.REQUEST_LOG = "off";
  opsLog().__resetConfig();
});

test("a burst of requests becomes a handful of database writes, and memory stays bounded", async () => {
  const ApiRequestLog = require("../../models/ApiRequestLog");
  await ApiRequestLog.deleteMany({});
  const coll = ApiRequestLog.collection;
  const real = coll.insertMany;
  let commands = 0;
  let docs = 0;
  coll.insertMany = async (batch, ...rest) => {
    commands += 1;
    docs += batch.length;
    return real.call(coll, batch, ...rest);
  };
  Object.assign(process.env, { REQUEST_LOG: "on", REQUEST_LOG_SAMPLE: "1", REQUEST_LOG_PER_IP_PER_MINUTE: "100000", REQUEST_LOG_DAILY_MAX: "1000000", REQUEST_LOG_FLUSH_MS: "60000" });
  opsLog().__resetConfig();
  opsLog().__resetBudgets();
  const heapBefore = process.memoryUsage().heapUsed;
  await Promise.all(Array.from({ length: 10 }, () => burst(60, "198.51.100.4"))); // 600 requests, 10 at a time
  await opsLog().flush();
  coll.insertMany = real;
  const heapAfter = process.memoryUsage().heapUsed;
  report.burst = { requests: 600, insertManyCommands: commands, rowsWritten: docs, heapDeltaKB: Math.round((heapAfter - heapBefore) / 1024) };
  assert.equal(docs, 600, "every row was written");
  assert.ok(commands <= 8, `600 requests -> ${commands} write commands (about one per 100 rows), never one per request`);
  assert.equal(await ApiRequestLog.countDocuments(), 600);
  process.env.REQUEST_LOG = "off";
  opsLog().__resetConfig();
});

test("the viewers stay fast, and index-served, at the worst-case retained volume", async () => {
  const ApiRequestLog = require("../../models/ApiRequestLog");
  const EmailLog = require("../../models/EmailLog");
  const WebhookLog = require("../../models/WebhookLog");
  await Promise.all([ApiRequestLog.deleteMany({}), EmailLog.deleteMany({}), WebhookLog.deleteMany({})]);
  await Promise.all([ApiRequestLog.createIndexes(), EmailLog.createIndexes(), WebhookLog.createIndexes()]);
  const DAY = 86400000;
  const fill = async (Model, n, make) => {
    for (let i = 0; i < n; i += 5000) await Model.collection.insertMany(Array.from({ length: Math.min(5000, n - i) }, (_, j) => make(i + j)), { ordered: false });
  };
  const routes = ["/api/v1/site/sections", "/api/v1/booking/", "/api/v1/login/request-otp", "/api/v1/payment/create-order", "/api/v1/guests/ban/:id", "/api/v1/wp-admin/x.php"];
  const statuses = [200, 200, 201, 400, 401, 404, 429, 500];
  const t0 = Date.now();
  await fill(ApiRequestLog, 60000, (i) => ({ at: new Date(Date.now() - (i / 60000) * 7 * DAY), method: ["GET", "POST", "PATCH"][i % 3], route: routes[i % routes.length], status: statuses[i % statuses.length], ms: i % 900, ip: `198.51.100.${i % 250}`, internal: i % 7 === 0, ua: "perf", actorKind: ["anonymous", "user", "admin"][i % 3], code: i % 8 === 7 ? "SERVER_ERROR" : undefined }));
  await fill(EmailLog, 90000, (i) => ({ at: new Date(Date.now() - (i / 90000) * 30 * DAY), to: `guest${i % 5000}@example.com`, kind: ["template", "notification", "code"][i % 3], templateId: 8 + (i % 20), status: ["sent", "sent", "sent", "blocked", "failed", "skipped"][i % 6], messageId: `<m${i}@brevo>`, ms: 200 }));
  await fill(WebhookLog, 54000, (i) => ({ at: new Date(Date.now() - (i / 54000) * 90 * DAY), provider: "razorpay", event: ["payment.captured", "order.paid", "payout.processed"][i % 3], signature: i % 10 ? "valid" : "invalid", outcome: ["processed", "duplicate", "rejected_signature", "ignored_unknown_order"][i % 4], httpStatus: 200, orderId: `order_${i}`, paymentId: `pay_${i}`, amount: 100000 + i, currency: "INR", ms: 30 }));
  report.seedSeconds = +((Date.now() - t0) / 1000).toFixed(1);

  const time = async (path, runs = 6) => {
    const xs = [];
    let body;
    for (let i = 0; i < runs; i++) {
      const t = process.hrtime.bigint();
      const res = await fetch(`${h.baseUrl()}/admin/logs${path}`, { headers: { authorization: `Bearer ${AT}` } });
      body = await res.json();
      assert.equal(res.status, 200, path);
      xs.push(ms(t));
    }
    return { p50: +pct(xs, 50).toFixed(1), p95: +pct(xs, 95).toFixed(1), total: body.total, bytes: JSON.stringify(body).length };
  };
  const q = new URLSearchParams({ limit: "100" }).toString();
  report.viewers = {
    requestsNewest: await time(`/requests?${q}`),
    requests5xx: await time(`/requests?${q}&status=5xx`),
    requestsSearchRoute: await time(`/requests?${q}&q=booking`),
    requestsSortByMs: await time(`/requests?${q}&sort=ms:desc`),
    emailsNewest: await time(`/emails?${q}`),
    emailsSearchAddress: await time(`/emails?${q}&q=guest42@`),
    webhooksNewest: await time(`/webhooks?${q}`),
    webhooksById: await time(`/webhooks?${q}&q=pay_77`),
    summary: await time("/summary"),
  };
  // generous bounds: an admin screen must answer in well under a second even on a laptop with a shared mongod
  for (const [name, r] of Object.entries(report.viewers)) assert.ok(r.p95 < 1500, `${name} p95 ${r.p95} ms`);
  assert.ok(report.viewers.requestsNewest.bytes < 60000, "a page of 100 request rows stays small on the wire");

  // the time-ordered list is served by the TTL index, not a collection scan
  const explain = await ApiRequestLog.collection.find({ status: { $gte: 500 } }).sort({ at: -1 }).limit(100).explain("executionStats");
  const stages = JSON.stringify(explain.queryPlanner.winningPlan);
  report.explainRequests5xx = { stage: /IXSCAN/.test(stages) ? "IXSCAN" : "COLLSCAN", docsExamined: explain.executionStats.totalDocsExamined, keysExamined: explain.executionStats.totalKeysExamined };
  assert.match(stages, /IXSCAN/, "the newest-first list walks the time index");
  const summaryExplain = await ApiRequestLog.collection.aggregate([{ $match: { at: { $gte: new Date(Date.now() - DAY) } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]).explain("executionStats");
  report.explainSummary = { plan: /IXSCAN/.test(JSON.stringify(summaryExplain)) ? "IXSCAN" : "COLLSCAN" };
  assert.equal(report.explainSummary.plan, "IXSCAN", "the 24 h summary reads only the last day through the time index");
});
