// Host reminder (docs/host-calendar-reminder.md): the account-wide overview and
// the "only on Majestic" confirmation. Real backend on an in-memory MongoDB,
// fake OTA on loopback; export / health timestamps are set directly in the
// database to stand in for time passing and for an OTA fetching the link.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const S = require("./syncguard-helpers");
const H = require("./setup");

const ota = new S.FakeOta();
const HOUR = 3_600_000;
const ago = (ms) => new Date(Date.now() - ms);
let ExternalCalendar;
let CalendarSyncAck;
let CalendarSyncLog;
let Booking;
let OpsFlag;
let flags;

before(async () => {
  await H.start();
  await ota.start();
  ExternalCalendar = require("../../models/ExternalCalendar");
  CalendarSyncAck = require("../../models/CalendarSyncAck");
  CalendarSyncLog = require("../../models/CalendarSyncLog");
  Booking = require("../../models/Booking");
  OpsFlag = require("../../models/OpsFlag");
  flags = require("../../services/calendarSync/flags");
  await Promise.all([ExternalCalendar.syncIndexes(), CalendarSyncLog.syncIndexes()]);
});
after(async () => {
  await ota.stop();
  await H.stop();
});

let seq = 0;
async function newHost() {
  const user = await H.makeUser();
  return { user, token: H.userToken(user) };
}
// A real connection through the API (the fake OTA answers the first read).
async function connect(h, listing, channel = "AIRBNB") {
  const p = `/rem${++seq}.ics`;
  ota.events(p, []);
  const r = await H.api("POST", `/calendarSync/properties/${listing._id}/connections`, { token: h.token, body: { channel, url: ota.url(p) } });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  await healthy(r.body.id);
  return r.body.id;
}
// a read that just worked
const healthy = (id) =>
  ExternalCalendar.updateOne({ _id: id }, { $set: { "sync.lastAttemptAt": new Date(), "sync.lastSuccessAt": new Date(), "sync.consecutiveFailures": 0 }, $unset: { "sync.lastErrorCode": "", "sync.anomaly": "" } });
const setExport = (id, fields) => ExternalCalendar.updateOne({ _id: id }, { $set: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`export.${k}`, v])) });
const unsetExport = (id, ...keys) => ExternalCalendar.updateOne({ _id: id }, { $unset: Object.fromEntries(keys.map((k) => [`export.${k}`, ""])) });
const overview = (h) => H.api("GET", "/calendarSync/host/overview", { token: h.token });
const onlyHere = (h, listing, body) => H.api("POST", `/calendarSync/properties/${listing._id}/only-here`, { token: h.token, body });
const stayIn = (res, listing) => res.body.data.listings.find((l) => l.id === String(listing._id));
const codes = (res, listing) => stayIn(res, listing).connections.map((c) => `${c.level}/${c.code}`);
async function eventually(fn, ms = 4000) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) return v;
    await H.sleep(40);
  }
}

test("panel data: every connection carries its attention; a stay without one reports onlyHere", async () => {
  const h = await newHost();
  const a = await H.makeListing(h.user);
  await connect(h, a);
  const res = await H.api("GET", `/calendarSync/properties/${a._id}/connections`, { token: h.token });
  assert.strictEqual(res.status, 200);
  const c = res.body.data.connections[0];
  assert.deepStrictEqual(Object.keys(c.attention).sort(), ["code", "level", "message", "verified"]);
  assert.deepStrictEqual({ level: c.attention.level, code: c.attention.code }, { level: "finish", code: "NOT_CONFIRMED" });
  assert.match(c.attention.message, /Airbnb/);
  assert.strictEqual(res.body.data.onlyHere, false);
  // an acknowledgement shows only while nothing is connected
  const b = await H.makeListing(h.user);
  await CalendarSyncAck.create({ _id: b._id, hostId: h.user._id });
  const bRes = await H.api("GET", `/calendarSync/properties/${b._id}/connections`, { token: h.token });
  assert.strictEqual(bRes.body.data.onlyHere, true);
  await CalendarSyncAck.create({ _id: a._id, hostId: h.user._id });
  const aRes = await H.api("GET", `/calendarSync/properties/${a._id}/connections`, { token: h.token });
  assert.strictEqual(aRes.body.data.onlyHere, false);
});

test("overview: only my stays that are in review or live", async () => {
  const A = await newHost();
  const B = await newHost();
  const live = await H.makeListing(A.user, { status: "active" });
  const review = await H.makeListing(A.user, { status: "processing" });
  const draft = await H.makeListing(A.user, { status: "incomplete" });
  const delisted = await H.makeListing(A.user, { status: "inactive" });
  const theirs = await H.makeListing(B.user, { status: "active" });
  const res = await overview(A);
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  const ids = res.body.data.listings.map((l) => l.id).sort();
  assert.deepStrictEqual(ids, [String(live._id), String(review._id)].sort());
  assert.ok(![draft, delisted, theirs].some((l) => ids.includes(String(l._id))));
  assert.deepStrictEqual(res.body.data.listings.map((l) => l.state), ["SETUP", "SETUP"]);
  assert.strictEqual(res.body.data.needsAction, 2);
  assert.strictEqual(res.body.data.paused, false);
  assert.ok(res.body.data.listings.every((l) => typeof l.title === "string" && ["active", "processing"].includes(l.status) && l.onlyHere === false && Array.isArray(l.connections)));
});

test("overview: nothing for a host without stays, an admin or a visitor", async () => {
  const empty = await newHost();
  assert.deepStrictEqual((await overview(empty)).body.data, { paused: false, needsAction: 0, listings: [] });
  const admin = await H.makeAdmin();
  const adminRes = await H.api("GET", "/calendarSync/host/overview", { token: H.adminToken(admin) });
  assert.strictEqual(adminRes.status, 200);
  assert.deepStrictEqual(adminRes.body.data.listings, []);
  assert.strictEqual((await H.api("GET", "/calendarSync/host/overview")).status, 401);
  assert.strictEqual((await H.api("GET", "/calendarSync/host/overview", { token: "not-a-token" })).status, 401);
});

test("overview: SETUP, ONLY_HERE after confirming, SETUP again after clearing", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  assert.strictEqual(stayIn(await overview(h), l).state, "SETUP");
  const on = await onlyHere(h, l, { onlyHere: true });
  assert.strictEqual(on.status, 200, JSON.stringify(on.body));
  assert.strictEqual(on.body.success, true);
  assert.strictEqual(on.body.data.onlyHere, true);
  const res = await overview(h);
  assert.deepStrictEqual({ state: stayIn(res, l).state, onlyHere: stayIn(res, l).onlyHere, needsAction: res.body.data.needsAction }, { state: "ONLY_HERE", onlyHere: true, needsAction: 0 });
  const off = await onlyHere(h, l, { onlyHere: false });
  assert.strictEqual(off.status, 200);
  assert.strictEqual(off.body.data.onlyHere, false);
  assert.strictEqual(stayIn(await overview(h), l).state, "SETUP");
  assert.strictEqual(await CalendarSyncAck.countDocuments({ _id: l._id }), 0);
});

test("overview: an acknowledgement is ignored and removed once a site is connected; SETUP again after disconnecting", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  assert.strictEqual((await onlyHere(h, l, { onlyHere: true })).status, 200);
  const id = await connect(h, l);
  const res = await overview(h);
  assert.deepStrictEqual({ state: stayIn(res, l).state, onlyHere: stayIn(res, l).onlyHere }, { state: "FINISH", onlyHere: false });
  assert.ok(await eventually(async () => (await CalendarSyncAck.countDocuments({ _id: l._id })) === 0), "the acknowledgement was removed in the background");
  const gone = await H.api("POST", `/calendarSync/connections/${id}/disconnect`, { token: h.token, body: { acknowledge: true } });
  assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
  assert.strictEqual(stayIn(await overview(h), l).state, "SETUP", "the reminder is back once nothing is connected");
});

test("overview: the state follows the connection through every step", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  const id = await connect(h, l);
  const step = async (label, state, expected, verified) => {
    const res = await overview(h);
    assert.strictEqual(stayIn(res, l).state, state, `${label}: stay ${JSON.stringify(stayIn(res, l))}`);
    assert.deepStrictEqual(codes(res, l), [expected], label);
    if (verified !== undefined) assert.strictEqual(stayIn(res, l).connections[0].verified, verified, label);
    return res;
  };
  await step("connected, link not added yet", "FINISH", "finish/NOT_CONFIRMED");
  const confirm = await H.api("POST", `/calendarSync/connections/${id}/confirm-export`, { token: h.token });
  assert.strictEqual(confirm.status, 200);
  await step("host said added, nobody asked yet", "WAIT", "wait/WAITING");
  await setExport(id, { hostConfirmedAt: ago(25 * HOUR) });
  await step("a day later, still nobody", "CHECK", "check/WAITING_LONG");
  await setExport(id, { hostConfirmedAt: ago(5 * HOUR), lastServedAt: ago(HOUR), lastServedAgent: "Other" });
  const unverified = await step("an unnamed requester after the host confirmed", "PROTECTED", "ok/UNVERIFIED", false);
  assert.strictEqual(unverified.body.data.needsAction, 0);
  await unsetExport(id, "hostConfirmedAt");
  await step("an unnamed requester, host never confirmed", "CHECK", "check/OPENED");
  await setExport(id, { hostConfirmedAt: ago(5 * HOUR), lastServedAgent: "Airbnb" });
  await step("the other site named itself", "PROTECTED", "ok/WORKING", true);
  await setExport(id, { lastServedAt: ago(13 * HOUR) });
  await step("nobody asked for 13 hours", "CHECK", "check/QUIET");
  await setExport(id, { lastServedAt: ago(HOUR), lastServedAgent: "Other" });
  await step("an unnamed requester again, silence turned into a request", "PROTECTED", "ok/UNVERIFIED");
  const rotate = await H.api("POST", `/calendarSync/connections/${id}/rotate-export`, { token: h.token });
  assert.strictEqual(rotate.status, 200);
  await step("the host replaced the Majestic link", "FINISH", "finish/NOT_CONFIRMED");
});

test("overview: a conflict beats a stale calendar; broken is fix; one failed check shows nothing; a paused sync is a soft wait", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  const id = await connect(h, l);
  await setExport(id, { hostConfirmedAt: ago(5 * HOUR), lastServedAt: ago(HOUR), lastServedAgent: "Airbnb" });
  assert.deepStrictEqual(codes(await overview(h), l), ["ok/WORKING"]);

  await ExternalCalendar.updateOne({ _id: id }, { $set: { "sync.lastSuccessAt": ago(4 * HOUR) } });
  assert.deepStrictEqual(codes(await overview(h), l), ["check/STALE"]);

  await OpsFlag.updateOne({ _id: "calendar_sync_paused" }, { $set: { enabled: true } }, { upsert: true });
  flags.resetCache();
  const paused = await overview(h);
  assert.deepStrictEqual(codes(paused, l), ["wait/PAUSED"]);
  assert.strictEqual(paused.body.data.paused, true);
  await OpsFlag.updateOne({ _id: "calendar_sync_paused" }, { $set: { enabled: false } });
  flags.resetCache();

  // an overlap with a Majestic booking is reported even while the calendar is stale
  await Booking.collection.insertOne({
    propertyId: l._id,
    source: "ical",
    status: "confirmed",
    checkIn: new Date(Date.now() + 10 * 86_400_000),
    checkOut: new Date(Date.now() + 12 * 86_400_000),
    nights: 2,
    external: { connectionId: new mongoose.Types.ObjectId(id), key: "k-conflict", state: "active", conflict: { kind: "paid_booking", at: new Date(), likelyMirror: false } },
  });
  assert.deepStrictEqual(codes(await overview(h), l), ["fix/OVERLAP"]);
  await Booking.collection.deleteMany({ propertyId: l._id });

  await healthy(id);
  await ExternalCalendar.updateOne({ _id: id }, { $set: { "sync.consecutiveFailures": 5, "sync.lastErrorCode": "NOT_FOUND" } });
  const broken = await overview(h);
  assert.deepStrictEqual(codes(broken, l), ["fix/BROKEN"]);
  assert.strictEqual(stayIn(broken, l).state, "FIX");
  assert.match(stayIn(broken, l).connections[0].message, /no longer works/);

  await ExternalCalendar.updateOne({ _id: id }, { $set: { "sync.consecutiveFailures": 1, "sync.lastErrorCode": "TIMEOUT" } });
  const retrying = await overview(h);
  assert.deepStrictEqual(codes(retrying, l), ["ok/RETRYING"]);
  assert.strictEqual(retrying.body.data.needsAction, 0);
});

test("overview: the most urgent connection decides the stay; disconnected and legacy rows behave", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  const air = await connect(h, l, "AIRBNB");
  await setExport(air, { hostConfirmedAt: ago(5 * HOUR), lastServedAt: ago(HOUR), lastServedAgent: "Airbnb" });
  const booking = await connect(h, l, "BOOKING_COM");
  let res = await overview(h);
  assert.strictEqual(stayIn(res, l).state, "FINISH");
  assert.deepStrictEqual(stayIn(res, l).connections.map((c) => `${c.channelLabel}:${c.level}`).sort(), ["Airbnb:ok", "Booking.com:finish"]);
  // once the second site is disconnected only the healthy one is left
  assert.strictEqual((await H.api("POST", `/calendarSync/connections/${booking}/disconnect`, { token: h.token, body: { acknowledge: true } })).status, 200);
  res = await overview(h);
  assert.deepStrictEqual({ state: stayIn(res, l).state, n: stayIn(res, l).connections.length }, { state: "PROTECTED", n: 1 });
  // a legacy import row has no channel and no Majestic link of its own: the channel is read from its link
  const legacyListing = await H.makeListing(h.user);
  await ExternalCalendar.collection.insertOne({ propertyId: legacyListing._id, kind: "import", url: "https://www.airbnb.com/calendar/ical/123456.ics?s=abc", hostId: h.user._id, lastFetched: new Date(), sync: { lastAttemptAt: new Date(), lastSuccessAt: new Date(), consecutiveFailures: 0 }, createdAt: new Date() });
  const legacy = await overview(h);
  assert.deepStrictEqual(stayIn(legacy, legacyListing).connections.map((c) => `${c.channelLabel}:${c.level}:${c.code}`), ["Airbnb:finish:NOT_CONFIRMED"]);
});

test("only-here: host only, strictly boolean, refused while a site is connected, idempotent, audited once", async () => {
  const h = await newHost();
  const other = await newHost();
  const admin = await H.makeAdmin();
  const l = await H.makeListing(h.user);
  const before = await CalendarSyncAck.countDocuments();
  // who may not
  assert.strictEqual((await onlyHere(other, l, { onlyHere: true })).status, 403);
  assert.strictEqual((await H.api("POST", `/calendarSync/properties/${l._id}/only-here`, { token: H.adminToken(admin), body: { onlyHere: true } })).status, 403);
  assert.strictEqual((await H.api("POST", `/calendarSync/properties/${l._id}/only-here`, { body: { onlyHere: true } })).status, 401);
  assert.strictEqual((await H.api("POST", `/calendarSync/properties/${new mongoose.Types.ObjectId()}/only-here`, { token: h.token, body: { onlyHere: true } })).status, 404);
  assert.ok([400, 404].includes((await H.api("POST", "/calendarSync/properties/not-an-id/only-here", { token: h.token, body: { onlyHere: true } })).status));
  // what is not a boolean
  for (const body of [{}, { onlyHere: "true" }, { onlyHere: 1 }, { onlyHere: null }, { onlyHere: [true] }, undefined]) {
    const r = await onlyHere(h, l, body);
    assert.strictEqual(r.status, 400, JSON.stringify(body));
    assert.strictEqual(r.body.code, "VALIDATION");
  }
  assert.strictEqual(await CalendarSyncAck.countDocuments(), before, "no refusal wrote anything");
  // many at once: one row, one journal line, no error
  const rs = await Promise.all(Array.from({ length: 10 }, () => onlyHere(h, l, { onlyHere: true })));
  assert.deepStrictEqual(rs.map((r) => r.status), Array(10).fill(200));
  assert.strictEqual(await CalendarSyncAck.countDocuments({ _id: l._id }), 1);
  const row = await CalendarSyncAck.findById(l._id).lean();
  assert.strictEqual(String(row.hostId), String(h.user._id));
  assert.ok(row.at instanceof Date);
  assert.strictEqual(await CalendarSyncLog.countDocuments({ propertyId: l._id, type: "only_here_confirmed" }), 1);
  // asking again keeps the first answer
  await onlyHere(h, l, { onlyHere: true });
  assert.strictEqual((await CalendarSyncAck.findById(l._id).lean()).at.getTime(), row.at.getTime());
  // clearing twice is fine and audited once
  const clears = await Promise.all([onlyHere(h, l, { onlyHere: false }), onlyHere(h, l, { onlyHere: false })]);
  assert.deepStrictEqual(clears.map((r) => r.status), [200, 200]);
  assert.strictEqual(await CalendarSyncAck.countDocuments({ _id: l._id }), 0);
  assert.strictEqual(await CalendarSyncLog.countDocuments({ propertyId: l._id, type: "only_here_cleared" }), 1);
  // not while a site is connected
  await connect(h, l);
  const blocked = await onlyHere(h, l, { onlyHere: true });
  assert.strictEqual(blocked.status, 409);
  assert.strictEqual(blocked.body.code, "HAS_CONNECTIONS");
  assert.strictEqual(await CalendarSyncAck.countDocuments({ _id: l._id }), 0);
  // clearing is always allowed
  assert.strictEqual((await onlyHere(h, l, { onlyHere: false })).status, 200);
});

test("tenant isolation: another host's confirmation and states are invisible and untouchable", async () => {
  const A = await newHost();
  const B = await newHost();
  const la = await H.makeListing(A.user);
  assert.strictEqual((await onlyHere(A, la, { onlyHere: true })).status, 200);
  const lb = await H.makeListing(B.user);
  const seenByB = (await overview(B)).body.data.listings.map((l) => l.id);
  assert.deepStrictEqual(seenByB, [String(lb._id)]);
  assert.strictEqual((await onlyHere(B, la, { onlyHere: false })).status, 403);
  assert.strictEqual(await CalendarSyncAck.countDocuments({ _id: la._id }), 1, "B could not clear A's confirmation");
  assert.strictEqual(stayIn(await overview(A), la).state, "ONLY_HERE");
});

test("no secrets: the overview never carries a calendar link, a Majestic link or a token", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  const id = await connect(h, l);
  await setExport(id, { hostConfirmedAt: ago(HOUR), lastServedAt: ago(HOUR), lastServedAgent: "Airbnb" });
  const conn = await ExternalCalendar.findById(id).lean();
  const res = await overview(h);
  const text = JSON.stringify(res.body);
  for (const secret of [conn.url, conn.secret, conn.urlHash, ota.base]) assert.ok(secret && !text.includes(secret), `leaked ${String(secret).slice(0, 12)}`);
  assert.ok(!/\.ics|https?:|calendarSync\/ics|secret|token|hostId|urlHash/i.test(text), text.slice(0, 300));
  assert.deepStrictEqual(Object.keys(stayIn(res, l)).sort(), ["connections", "id", "onlyHere", "state", "status", "title"]);
  assert.deepStrictEqual(Object.keys(stayIn(res, l).connections[0]).sort(), ["channel", "channelLabel", "code", "id", "level", "message", "name", "verified"]);
});

test("cost: 20 stays with 3 connections each are read in a handful of operations; at most 50 stays are returned", async () => {
  const h = await newHost();
  const listings = [];
  for (let i = 0; i < 20; i++) listings.push(await H.makeListing(h.user));
  const rows = [];
  for (const l of listings) {
    for (const channel of ["AIRBNB", "BOOKING_COM", "AGODA"]) {
      rows.push({ propertyId: l._id, kind: "import", channel, name: channel, status: "active", url: `https://example.test/${crypto.randomBytes(6).toString("hex")}.ics`, secret: crypto.randomBytes(24).toString("base64url"), hostId: h.user._id, sync: { lastAttemptAt: new Date(), lastSuccessAt: new Date(), consecutiveFailures: 0 }, createdAt: new Date() });
    }
  }
  await ExternalCalendar.insertMany(rows);
  await overview(h); // warm the ops-flag cache and the connection pool
  const ops = [];
  let res;
  try {
    mongoose.set("debug", (collection, method) => ops.push(`${collection}.${method}`));
    res = await overview(h);
  } finally {
    mongoose.set("debug", false);
  }
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.data.listings.length, 20);
  assert.ok(res.body.data.listings.every((l) => l.connections.length === 3));
  const dbOps = ops.filter((o) => !/^(users|admins)\./.test(o));
  assert.ok(dbOps.length <= 6, `overview issued ${dbOps.length}: ${dbOps.join(", ")}`);
  // the count means something only if the expected reads are in it (the aggregate included)
  for (const expected of [/^listingproperties\./, /^externalcalendars\./, /^calendarsyncacks\./, /^bookings\.aggregate/]) assert.ok(dbOps.some((o) => expected.test(o)), `no ${expected} in: ${dbOps.join(", ")}`);
  // the cap
  const many = await newHost();
  const created = [];
  for (let i = 0; i < 55; i++) created.push(String((await H.makeListing(many.user))._id));
  const capped = await overview(many);
  assert.strictEqual(capped.body.data.listings.length, 50);
  assert.deepStrictEqual(capped.body.data.listings.map((l) => l.id), created.slice(5).reverse(), "the newest 50, newest first");
  assert.strictEqual(capped.body.data.needsAction, 50);
});

test("an acknowledgement dies with the connection: connect, then disconnect with no overview in between, and the stay is SETUP again", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  assert.strictEqual((await onlyHere(h, l, { onlyHere: true })).status, 200);
  const id = await connect(h, l);
  assert.ok(await eventually(async () => (await CalendarSyncAck.countDocuments({ _id: l._id })) === 0), "the connect itself removed the acknowledgement");
  const gone = await H.api("POST", `/calendarSync/connections/${id}/disconnect`, { token: h.token, body: { acknowledge: true } });
  assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
  assert.strictEqual(stayIn(await overview(h), l).state, "SETUP", "never ONLY_HERE again by a statement made before the site was connected");
});

test("the background clean-up never deletes an acknowledgement newer than the overview that triggered it", async () => {
  const reminder = require("../../services/calendarSync/reminder");
  const h = await newHost();
  const l = await H.makeListing(h.user);
  await ExternalCalendar.insertMany([{ propertyId: l._id, kind: "import", channel: "AIRBNB", name: "Airbnb", status: "active", url: "https://example.test/raced.ics", secret: crypto.randomBytes(24).toString("base64url"), hostId: h.user._id, sync: { lastAttemptAt: new Date(), lastSuccessAt: new Date(), consecutiveFailures: 0 }, createdAt: new Date() }]);
  await CalendarSyncAck.create({ _id: l._id, hostId: h.user._id }); // said just now
  await reminder.hostOverview({ actorId: String(h.user._id), now: new Date(Date.now() - 60_000) }); // an overview that began a minute ago
  await H.sleep(400);
  assert.strictEqual(await CalendarSyncAck.countDocuments({ _id: l._id }), 1, "the newer acknowledgement survived");
  await reminder.hostOverview({ actorId: String(h.user._id), now: new Date(Date.now() + 60_000) }); // one that began after it
  assert.ok(await eventually(async () => (await CalendarSyncAck.countDocuments({ _id: l._id })) === 0), "an acknowledgement older than the overview is removed");
});

test("only-here is refused while a site is still reading the stay's Majestic link; a stopped link, an old request, an unnamed reader or a calendar app do not block", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  const id = await connect(h, l);
  // the host disconnects the site but the Majestic link stays on (the default); Airbnb keeps fetching it
  assert.strictEqual((await H.api("POST", `/calendarSync/connections/${id}/disconnect`, { token: h.token, body: { acknowledge: true } })).status, 200);
  await setExport(id, { lastServedAt: ago(2 * HOUR), lastServedAgent: "Airbnb" });
  const blocked = await onlyHere(h, l, { onlyHere: true });
  assert.strictEqual(blocked.status, 409, JSON.stringify(blocked.body));
  assert.strictEqual(blocked.body.code, "LINK_IN_USE");
  assert.match(blocked.body.message, /Airbnb/);
  assert.match(blocked.body.message, /stop its Majestic link first/, "a disconnected site's link has a Stop link button");
  assert.ok(!/\u2014/.test(blocked.body.message));
  assert.strictEqual(await CalendarSyncAck.countDocuments({ _id: l._id }), 0, "nothing was written");
  for (const [agent, age] of [["Other", 2 * HOUR], ["Google Calendar", 2 * HOUR], ["Calendar app", 2 * HOUR], ["Airbnb", 49 * HOUR]]) {
    await setExport(id, { lastServedAt: ago(age), lastServedAgent: agent });
    assert.strictEqual((await onlyHere(h, l, { onlyHere: true })).status, 200, `${agent}, ${age / HOUR} h ago is not evidence`);
    assert.strictEqual((await onlyHere(h, l, { onlyHere: false })).status, 200);
  }
  // stopping the Majestic link is the way out
  await setExport(id, { lastServedAt: ago(HOUR), lastServedAgent: "Booking.com" });
  assert.strictEqual((await onlyHere(h, l, { onlyHere: true })).status, 409);
  assert.strictEqual((await H.api("POST", `/calendarSync/connections/${id}/stop-export`, { token: h.token })).status, 200);
  assert.strictEqual((await onlyHere(h, l, { onlyHere: true })).status, 200);
  // an old Majestic-only feed (no connection) that Agoda still reads blocks the same way
  const legacy = await H.makeListing(h.user);
  await ExternalCalendar.collection.insertOne({ propertyId: legacy._id, kind: "export", secret: crypto.randomBytes(16).toString("hex"), canonical: true, export: { lastServedAt: ago(HOUR), lastServedAgent: "Agoda" }, createdAt: new Date() });
  const legacyBlocked = await onlyHere(h, legacy, { onlyHere: true });
  assert.strictEqual(legacyBlocked.status, 409);
  assert.match(legacyBlocked.body.message, /Agoda/);
  assert.match(legacyBlocked.body.message, /remove the older link from Agoda/, "an older feed has no Stop button: it is removed in the other site");
  assert.ok(!/\u2014/.test(legacyBlocked.body.message));
  // the same old feed that nobody has requested (or only a calendar app did) is no evidence, and is never listed as a connection
  const quiet = await H.makeListing(h.user);
  await ExternalCalendar.collection.insertOne({ propertyId: quiet._id, kind: "export", secret: crypto.randomBytes(16).toString("hex"), canonical: true, export: { lastServedAgent: null }, createdAt: new Date() });
  assert.deepStrictEqual(stayIn(await overview(h), quiet).connections, []);
  assert.strictEqual((await onlyHere(h, quiet, { onlyHere: true })).status, 200);
});

test("a duplicate-key answer to a concurrent confirmation is a success; any other database error is not swallowed", async () => {
  const reminder = require("../../services/calendarSync/reminder");
  const h = await newHost();
  const l = await H.makeListing(h.user);
  const original = CalendarSyncAck.updateOne;
  try {
    CalendarSyncAck.updateOne = async () => {
      throw Object.assign(new Error("duplicate"), { code: 11000 });
    };
    assert.deepStrictEqual(await reminder.setOnlyHere({ listing: l, actorId: String(h.user._id), onlyHere: true }), { onlyHere: true });
    CalendarSyncAck.updateOne = async () => {
      throw Object.assign(new Error("database is down"), { code: 13 });
    };
    await assert.rejects(() => reminder.setOnlyHere({ listing: l, actorId: String(h.user._id), onlyHere: true }), /database is down/);
  } finally {
    CalendarSyncAck.updateOne = original;
  }
});

test("a booking that only mirrors Majestic's own is not an overlap, and a row ending today does not count; one ending tomorrow does", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  const id = await connect(h, l);
  await setExport(id, { hostConfirmedAt: ago(5 * HOUR), lastServedAt: ago(HOUR), lastServedAgent: "Airbnb" });
  const DAY = 86_400_000;
  const todayUtc = new Date(Math.floor(Date.now() / DAY) * DAY);
  const row = (key, checkOut, likelyMirror) => ({ propertyId: l._id, source: "ical", status: "confirmed", checkIn: new Date(checkOut.getTime() - 2 * DAY), checkOut, nights: 2, external: { connectionId: new mongoose.Types.ObjectId(id), key, state: "active", conflict: { kind: "paid_booking", at: new Date(), likelyMirror } } });
  await Booking.collection.insertOne(row("mirror", new Date(todayUtc.getTime() + 5 * DAY), true));
  assert.deepStrictEqual(codes(await overview(h), l), ["ok/WORKING"], "a likely mirror of Majestic's own booking is not an overlap");
  await Booking.collection.insertOne(row("ends-today", todayUtc, false));
  assert.deepStrictEqual(codes(await overview(h), l), ["ok/WORKING"], "a stay that ended by today is history");
  await Booking.collection.insertOne(row("ends-tomorrow", new Date(todayUtc.getTime() + DAY), false));
  assert.deepStrictEqual(codes(await overview(h), l), ["fix/OVERLAP"]);
});

test("a replaced Majestic link: finish, then wait once re-confirmed, then working once the other site reads the new one", async () => {
  const h = await newHost();
  const l = await H.makeListing(h.user);
  const id = await connect(h, l);
  await H.api("POST", `/calendarSync/connections/${id}/confirm-export`, { token: h.token });
  await setExport(id, { lastServedAt: ago(HOUR), lastServedAgent: "Airbnb" });
  assert.deepStrictEqual(codes(await overview(h), l), ["ok/WORKING"]);
  assert.strictEqual((await H.api("POST", `/calendarSync/connections/${id}/rotate-export`, { token: h.token })).status, 200);
  assert.deepStrictEqual(codes(await overview(h), l), ["finish/NOT_CONFIRMED"], "the old link's requests say nothing about the new one");
  await H.api("POST", `/calendarSync/connections/${id}/confirm-export`, { token: h.token });
  assert.deepStrictEqual(codes(await overview(h), l), ["wait/WAITING"]);
  await setExport(id, { lastServedAt: new Date(), lastServedAgent: "Airbnb" });
  assert.deepStrictEqual(codes(await overview(h), l), ["ok/WORKING"]);
});

test("acknowledging while a site is being connected never leaves the stay ONLY_HERE", async () => {
  for (let i = 0; i < 3; i++) {
    const h = await newHost();
    const l = await H.makeListing(h.user);
    const p = `/race${++seq}.ics`;
    ota.events(p, []);
    const [said, connected] = await Promise.all([onlyHere(h, l, { onlyHere: true }), H.api("POST", `/calendarSync/properties/${l._id}/connections`, { token: h.token, body: { channel: "AIRBNB", url: ota.url(p) } })]);
    assert.ok([200, 409].includes(said.status), String(said.status));
    assert.strictEqual(connected.status, 201, JSON.stringify(connected.body));
    assert.strictEqual(stayIn(await overview(h), l).state, "FINISH", "a connected stay is judged by its connection, whatever order the two arrived in");
    assert.ok(await eventually(async () => (await CalendarSyncAck.countDocuments({ _id: l._id })) === 0), "no acknowledgement left beside the connection");
  }
});
