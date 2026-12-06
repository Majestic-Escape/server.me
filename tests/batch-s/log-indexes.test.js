// The log collections expire by themselves (a TTL index on `at`): that index is
// what keeps them from filling a free database tier, and the API starts with
// autoIndex off, so it must be created on boot and re-applied when a lifetime
// (REQUEST_LOG_TTL_DAYS ...) changes. Node's test runner + in-memory replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const h = require("./setup");

const opsLog = () => require("../../services/opsLog");
const { ttlSeconds } = require("../../config/logging");
const COLLECTIONS = { emaillogs: ttlSeconds.emails, apirequestlogs: ttlSeconds.requests, webhooklogs: ttlSeconds.webhooks };
const indexes = (name) => mongoose.connection.collection(name).indexes();
const ttlOf = async (name) => (await indexes(name)).find((i) => i.name === "ttl");

test.before(async () => {
  await h.start();
});
test.after(async () => h.stop());

test("the API creates the log indexes by itself on boot (nothing in the test harness did it)", async () => {
  for (let i = 0; i < 100; i++) {
    const found = await Promise.all(Object.keys(COLLECTIONS).map(async (c) => !!(await mongoose.connection.db.listCollections({ name: c }).toArray()).length && !!(await ttlOf(c).catch(() => null))));
    if (found.every(Boolean)) break;
    await h.sleep(100);
  }
  for (const [name, seconds] of Object.entries(COLLECTIONS)) {
    const ttl = await ttlOf(name);
    assert.ok(ttl, `${name} has its TTL index`);
    assert.deepEqual(ttl.key, { at: 1 });
    assert.equal(ttl.expireAfterSeconds, seconds, name);
  }
  const audit = await indexes("adminauditlogs");
  assert.ok(audit.some((i) => JSON.stringify(i.key) === JSON.stringify({ createdAt: -1 })), "the audit list is served by an index");
  assert.ok(audit.some((i) => JSON.stringify(i.key) === JSON.stringify({ actorId: 1, createdAt: -1 })));
});

test("the defaults: 7 days of requests, 30 of emails, 90 of webhooks", () => {
  assert.deepEqual([ttlSeconds.requests, ttlSeconds.emails, ttlSeconds.webhooks].map((s) => s / 86400), [7, 30, 90]);
});

test("a changed lifetime is applied to the existing index in place", async () => {
  const db = mongoose.connection.db;
  await db.command({ collMod: "apirequestlogs", index: { name: "ttl", expireAfterSeconds: 120 } });
  assert.equal((await ttlOf("apirequestlogs")).expireAfterSeconds, 120);
  const failures = await opsLog().ensureIndexes();
  assert.deepEqual(failures, []);
  assert.equal((await ttlOf("apirequestlogs")).expireAfterSeconds, ttlSeconds.requests);
});

test("ensureIndexes never throws: a failure is reported, not raised", async () => {
  const Model = require("../../models/EmailLog");
  const real = Model.createIndexes;
  Model.createIndexes = async () => {
    throw new Error("not authorized");
  };
  try {
    const failures = await opsLog().ensureIndexes();
    assert.equal(failures.length, 1);
    assert.match(failures[0], /emaillogs.*not authorized/);
  } finally {
    Model.createIndexes = real;
  }
});

test("rows really expire: the TTL index removes a row older than its lifetime", async () => {
  // the TTL monitor runs about once a minute; make it run now
  await mongoose.connection.db.admin().command({ setParameter: 1, ttlMonitorSleepSecs: 1 }).catch(() => null);
  const coll = mongoose.connection.collection("emaillogs");
  await coll.deleteMany({});
  await coll.insertMany([{ at: new Date(Date.now() - (ttlSeconds.emails + 3600) * 1000), to: "old@example.com" }, { at: new Date(), to: "new@example.com" }]);
  let left = 2;
  for (let i = 0; i < 80 && left !== 1; i++) {
    await h.sleep(500);
    left = await coll.countDocuments();
  }
  assert.equal(left, 1, "the old row was deleted by MongoDB itself");
  assert.equal((await coll.findOne()).to, "new@example.com");
});

test("the id of the API request is indexed on every log, so opening a record does not scan the collection", async () => {
  await opsLog().ensureIndexes();
  for (const name of ["apirequestlogs", "emaillogs", "webhooklogs", "adminauditlogs"]) {
    const rid = (await indexes(name)).find((i) => JSON.stringify(i.key) === JSON.stringify({ rid: 1 }));
    assert.ok(rid, `${name} has an index on rid`);
    assert.equal(rid.sparse, true, `${name}: rows without a request id are not indexed`);
  }
});
