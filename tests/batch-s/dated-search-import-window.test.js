// The importer's window: SyncGuard saves an imported booking, then claims its
// nights in the ledger. An importer that stops between the two (a crash, a
// killed instance, a timeout) leaves a live import that owns no ledger row.
// Until the next full pass, dated search offered those nights while
// check-dates showed them taken and checkout refused them (importedOverlap).
// Dated search now applies the same rule as checkout; a search that cannot
// check availability says so (503 AVAILABILITY_UNVERIFIED), never offers.
// Real API and sync engine; the stop is simulated by failing claimNights.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const S = require("./syncguard-helpers");
const H = require("./setup");

const ota = new S.FakeOta();
let Booking;
let BookingNight;
let engine;
let ledger;

before(async () => {
  await H.start();
  await ota.start();
  Booking = require("../../models/Booking");
  BookingNight = require("../../models/BookingNight");
  engine = require("../../services/calendarSync/engine");
  ledger = require("../../services/calendarSync/ledger");
});
after(async () => {
  await ota.stop();
  await H.stop();
});

let seq = 0;
async function setup() {
  const host = await H.makeUser();
  const listing = await H.makeListing(host);
  return { host, listing, hostToken: H.userToken(host) };
}
const ev = (uid, from, to) => ({ uid: `${uid}@ota.test`, start: S.day(from), end: S.day(to), summary: "Reserved" });
// Connected with an empty calendar (connecting runs a first sync); `events` appear in the feed afterwards.
async function connect(x, events) {
  const p = `/win-${++seq}.ics`;
  ota.events(p, []);
  const conn = await H.api("POST", `/calendarSync/properties/${x.listing._id}/connections`, { token: x.hostToken, body: { channel: "AIRBNB", url: ota.url(p) } });
  assert.strictEqual(conn.status, 201, JSON.stringify(conn.body));
  ota.events(p, events);
  return { id: conn.body.id, path: p };
}
// One sync that stops right after saving a new (or moved) import: claimNights never writes.
async function syncThatStops(connId) {
  const real = ledger.claimNights;
  let stopped = 0;
  ledger.claimNights = async () => {
    stopped++;
    throw new Error("simulated stop between saving the booking and claiming its nights");
  };
  try {
    return { result: await engine.syncConnection(connId, { force: true }), stopped };
  } finally {
    ledger.claimNights = real;
  }
}
const imports = (x) => Booking.find({ propertyId: x.listing._id, source: "ical" }).sort({ _id: 1 }).lean();
const rowsOf = (id) => BookingNight.find({ bookingId: id }).lean();

async function searchOffers(x, d, n = 1) {
  const s = await H.api("GET", `/properties/search-properties?from=${S.day(d)}&to=${S.day(d + n)}&limit=50`);
  assert.strictEqual(s.status, 200, JSON.stringify(s.body).slice(0, 200));
  return (s.body.data || []).some((l) => String(l._id) === String(x.listing._id));
}
async function checkDatesTaken(x, d) {
  const cd = await H.api("GET", `/booking/check-dates/${x.listing._id}`);
  assert.strictEqual(cd.status, 200);
  return cd.body.data.includes(S.day(d));
}
// search, check-dates and checkout for the night d → d+1 (checkout last: a success leaves a hold)
async function sources(x, d) {
  const offered = await searchOffers(x, d);
  const taken = await checkDatesTaken(x, d);
  const guest = await H.makeUser();
  const co = await H.api("POST", "/booking", { token: H.userToken(guest), body: H.bookingBody(x.listing, { checkIn: S.day(d), checkOut: S.day(d + 1) }) });
  return { offered, taken, checkout: co.status };
}
const agreeTaken = (src, label) => assert.deepStrictEqual(src, { offered: false, taken: true, checkout: 409 }, `${label}: search, check-dates and checkout all say taken`);
const agreeFree = (src, label) => assert.deepStrictEqual(src, { offered: true, taken: false, checkout: 201 }, `${label}: search, check-dates and checkout all say free`);

test("importer stops after saving the booking: the import owns no ledger row, and search agrees with check-dates and checkout", async () => {
  const x = await setup();
  const c = await connect(x, [ev("STOP", 300, 302)]);
  const { result, stopped } = await syncThatStops(c.id);
  assert.strictEqual(stopped, 1, "the importer reached the claim and stopped there");
  assert.notStrictEqual(result.ok, true, "the sync did not finish");
  const [imp] = await imports(x);
  assert.ok(imp, "the booking was saved");
  assert.strictEqual(imp.status, "confirmed");
  assert.deepStrictEqual(await rowsOf(imp._id), [], "the stored state: a live import with no ledger row");
  agreeTaken(await sources(x, 300), "first night");
  agreeTaken(await sources(x, 301), "last night");
  // a range that only touches the import on one night is refused too
  assert.strictEqual(await searchOffers(x, 299, 3), false, "a longer stay over the import is not offered");
});

test("restart and repeated incremental syncs keep the stored state, and search keeps agreeing; the full pass claims the nights", async () => {
  const x = await setup();
  const c = await connect(x, [ev("REP", 310, 312)]);
  await syncThatStops(c.id);
  const [imp] = await imports(x);
  // A restarted instance holds nothing in memory: every answer comes from the stored state. Incremental syncs
  // find the import unchanged and do not claim (only a full pass does), so the stored state persists.
  for (let i = 0; i < 3; i++) {
    const r = await engine.syncConnection(c.id, { force: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual((await imports(x)).length, 1, "no duplicate import");
    assert.deepStrictEqual(await rowsOf(imp._id), [], `incremental sync ${i + 1} leaves the nights unclaimed`);
    assert.strictEqual(await searchOffers(x, 310), false, `incremental sync ${i + 1}: search still agrees`);
  }
  agreeTaken(await sources(x, 310), "after incremental syncs");
  const full = await engine.syncConnection(c.id, { force: true, full: true });
  assert.strictEqual(full.ok, true, JSON.stringify(full));
  assert.deepStrictEqual((await rowsOf(imp._id)).map((r) => r.date.toISOString().slice(0, 10)).sort(), [S.day(310), S.day(311)], "the full pass claimed both nights");
  agreeTaken(await sources(x, 311), "after the full pass");
});

test("active hold: a guest's live hold keeps the night; once it expires the import still blocks it; the hold cannot be paid", async () => {
  const x = await setup();
  const guest = await H.makeUser();
  const gt = H.userToken(guest);
  const held = await H.api("POST", "/booking", { token: gt, body: H.bookingBody(x.listing, { checkIn: S.day(320), checkOut: S.day(321) }) });
  assert.strictEqual(held.status, 201, JSON.stringify(held.body));
  const hold = held.body.data;
  const c = await connect(x, [ev("HOLD", 320, 322)]);
  await syncThatStops(c.id);
  const [imp] = await imports(x);
  assert.deepStrictEqual(await rowsOf(imp._id), [], "the import owns no row");
  assert.strictEqual((await rowsOf(hold._id)).length, 1, "the hold still owns its night");
  // live hold: every source says taken for another guest
  agreeTaken(await sources(x, 320), "live hold");
  // the hold expires: its row is dead weight, the import alone blocks the night
  await BookingNight.updateMany({ bookingId: hold._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  agreeTaken(await sources(x, 320), "expired hold, unclaimed import");
  // the hold's own guest cannot pay for a night an import covers
  const order = await H.api("POST", "/payment/create-order", { token: gt, body: { bookingId: hold._id, amount: hold.quote.totalPaise } });
  assert.notStrictEqual(order.status, 200, `paying the hold is refused: ${JSON.stringify(order.body).slice(0, 200)}`);
  assert.strictEqual(await searchOffers(x, 320), false, "after the refused payment search still says taken");
});

test("back-to-back stays: the import's check-out day and the night before its check-in stay bookable everywhere", async () => {
  const x = await setup();
  const c = await connect(x, [ev("B2B", 330, 332)]);
  await syncThatStops(c.id);
  agreeTaken(await sources(x, 331), "inside the import");
  agreeFree(await sources(x, 332), "the import's check-out day (a stay starting then)");
  agreeFree(await sources(x, 329), "the night before its check-in (a stay ending then)");
});

test("moved import: the importer stops after moving the booking; the new nights are blocked everywhere, the old ones are free", async () => {
  const x = await setup();
  const c = await connect(x, [ev("MOVE", 340, 342)]);
  assert.strictEqual((await engine.syncConnection(c.id, { force: true })).ok, true);
  const [imp] = await imports(x);
  assert.strictEqual((await rowsOf(imp._id)).length, 2);
  ota.events(c.path, [ev("MOVE", 345, 347)]);
  const { stopped } = await syncThatStops(c.id);
  assert.strictEqual(stopped, 1);
  const moved = await Booking.findById(imp._id).lean();
  assert.strictEqual(moved.checkIn.toISOString().slice(0, 10), S.day(345), "the booking was moved");
  assert.deepStrictEqual(await rowsOf(imp._id), [], "old rows released, new nights not claimed");
  agreeTaken(await sources(x, 345), "new nights");
  agreeFree(await sources(x, 340), "old nights");
});

test("availability that cannot be checked: a dated search answers 503 AVAILABILITY_UNVERIFIED and offers nothing; an undated search still answers", async () => {
  const x = await setup();
  for (const [Model, label] of [[BookingNight, "ledger"], [Booking, "imports"]]) {
    const real = Model.distinct;
    Model.distinct = function () {
      const q = real.apply(this, arguments);
      q.exec = async () => { throw new Error(`simulated ${label} timeout`); };
      return q;
    };
    try {
      const dated = await H.api("GET", `/properties/search-properties?from=${S.day(350)}&to=${S.day(351)}&limit=50`);
      assert.strictEqual(dated.status, 503, `${label}: ${JSON.stringify(dated.body).slice(0, 200)}`);
      assert.strictEqual(dated.body.code, "AVAILABILITY_UNVERIFIED");
      assert.strictEqual(dated.body.data, undefined, "no listing is offered");
      const undated = await H.api("GET", "/properties/search-properties?limit=50");
      assert.strictEqual(undated.status, 200, `${label}: the undated path does not read availability`);
      assert.ok(undated.body.data.some((l) => String(l._id) === String(x.listing._id)));
    } finally {
      Model.distinct = real;
    }
  }
  assert.strictEqual((await H.api("GET", `/properties/search-properties?from=${S.day(350)}&to=${S.day(351)}&limit=50`)).status, 200, "recovers at once");
});

test("undated search is unchanged: imports do not hide a listing without dates, and the response stays cacheable", async () => {
  const x = await setup();
  const c = await connect(x, [ev("UND", 360, 362)]);
  await syncThatStops(c.id);
  const res = await fetch(`${H.baseUrl()}/properties/search-properties?limit=50`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.ok(body.data.some((l) => String(l._id) === String(x.listing._id)), "the listing is listed without dates");
  const dated = await fetch(`${H.baseUrl()}/properties/search-properties?from=${S.day(360)}&to=${S.day(361)}&limit=50`);
  assert.strictEqual(dated.status, 200);
  assert.ok(!(await dated.json()).data.some((l) => String(l._id) === String(x.listing._id)), "with dates it is not offered");
  const cacheOf = (r) => ({ browser: r.headers.get("cache-control"), cdn: r.headers.get("cdn-cache-control") });
  const { BROWSER_DIRECTIVE, CDN_DIRECTIVE } = require("../../utils/httpCache");
  if (cacheOf(res).browser) assert.deepStrictEqual(cacheOf(res), { browser: BROWSER_DIRECTIVE, cdn: CDN_DIRECTIVE }, "undated keeps the catalogue cache headers");
  assert.notStrictEqual(cacheOf(dated).cdn, CDN_DIRECTIVE, "a dated search is never edge-cached");
});
