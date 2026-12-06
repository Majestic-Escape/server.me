// What a cancellation does to every calendar a stay shows up in (owner request
// 2026-12-06): the guest-facing availability (search, check-dates, checkout),
// the host's own calendar reads, the iCal feeds Majestic gives the OTAs, and
// the OTA imports sharing the same nights (SyncGuard / A9).
//   guest cancels  -> the nights are free everywhere, the OTA feed drops them
//   host cancels   -> the nights are handed in place to a host block: never free
//                     for a moment, still "Not available" to the OTAs, only an
//                     admin can reopen them, and a live OTA booking on the same
//                     nights takes over when they are reopened (A9)
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const S = require("./syncguard-helpers");
const H = require("./setup");

const ota = new S.FakeOta();
let Booking;
let BookingNight;
let engine;
let exportFeed;
let GT;
let AT;

before(async () => {
  await H.start();
  await ota.start();
  Booking = require("../../models/Booking");
  BookingNight = require("../../models/BookingNight");
  engine = require("../../services/calendarSync/engine");
  exportFeed = require("../../services/calendarSync/exportFeed");
  GT = H.userToken(await H.makeUser({ firstName: "Priya" }));
  AT = H.adminToken(await H.makeAdmin());
});
after(async () => {
  await ota.stop();
  await H.stop();
});

let seq = 0;
async function setup() {
  const host = await H.makeUser({ role: "host" });
  const listing = await H.makeListing(host, { bookingType: { manual: false }, cancellationType: { moderate: true } });
  return { host, listing, hostToken: H.userToken(host) };
}
async function guestPays(x, from, nights = 2) {
  const b = (await H.api("POST", "/booking/", { token: GT, body: H.bookingBody(x.listing, { checkIn: S.day(from), checkOut: S.day(from + nights) }) })).body.data;
  const o = (await H.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  const p = H.razorpay().__registerPayment({ id: `pay_cal${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  const v = await H.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: H.signature(o.id, p.id) } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal((await H.api("POST", "/booking/updateStatus", { token: GT, body: { bookingId: b._id } })).status, 200);
  return b;
}
const hostCancel = (x, b, reason = "dates_unavailable") => H.api("PATCH", "/booking/host/terminate", { token: x.hostToken, body: { bookingId: b._id, reason } });
const guestCancel = (b) => H.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: b._id } });
const unblock = (x, d, token = x.hostToken) => H.api("POST", `/booking/unblock-dates/${x.listing._id}`, { token, body: { selectedDate: S.day(d) } });
const ev = (uid, from, to) => ({ uid: `${uid}@ota.test`, start: S.day(from), end: S.day(to), summary: "Reserved" });
async function connect(x, events) {
  const p = `/cal-${++seq}.ics`;
  ota.events(p, events);
  const conn = await H.api("POST", `/calendarSync/properties/${x.listing._id}/connections`, { token: x.hostToken, body: { channel: "AIRBNB", url: ota.url(p) } });
  assert.equal(conn.status, 201, JSON.stringify(conn.body));
  await engine.syncConnection(conn.body.id, { force: true });
  return { id: conn.body.id, path: p };
}
const imports = (x) => Booking.find({ propertyId: x.listing._id, source: "ical" }).sort({ _id: 1 }).lean();
async function owner(x, d) {
  const rows = await BookingNight.find({ propertyId: x.listing._id, date: new Date(`${S.day(d)}T00:00:00Z`) }).lean();
  assert.ok(rows.length <= 1, "one ledger owner per night");
  return rows[0] ? String(rows[0].bookingId) : null;
}
// what a customer meets for the one night d -> d+1 (checkout last: a success leaves a hold)
async function sources(x, d) {
  const s = await H.api("GET", `/properties/search-properties?from=${S.day(d)}&to=${S.day(d + 1)}&limit=50`);
  assert.equal(s.status, 200, JSON.stringify(s.body).slice(0, 200));
  const offered = (s.body.data || []).some((l) => String(l._id) === String(x.listing._id));
  const cd = await H.api("GET", `/booking/check-dates/${x.listing._id}`);
  assert.equal(cd.status, 200);
  const taken = cd.body.data.includes(S.day(d));
  const guest = await H.makeUser();
  const co = await H.api("POST", "/booking", { token: H.userToken(guest), body: H.bookingBody(x.listing, { checkIn: S.day(d), checkOut: S.day(d + 1) }) });
  return { offered, taken, checkout: co.status };
}
const agreeTaken = (src, label) => assert.deepEqual(src, { offered: false, taken: true, checkout: 409 }, `${label}: search, check-dates and checkout all say taken`);
const agreeFree = (src, label) => assert.deepEqual(src, { offered: true, taken: false, checkout: 201 }, `${label}: search, check-dates and checkout all say free`);
// the feed an OTA fetches: [[firstNight, lastNight+1], ...]
async function feed(x) {
  const items = await exportFeed.feedItems({ row: { kind: "export", propertyId: x.listing._id }, now: new Date(), propagation: false });
  return items.map((i) => [i.start.toISOString().slice(0, 10), i.end.toISOString().slice(0, 10)]);
}
const blockedList = async (x) => (await H.api("GET", `/booking/blocked-dates/${x.listing._id}`, { token: x.hostToken })).body;

test("guest cancels: the nights are free for every customer and leave the OTA feed", async () => {
  const x = await setup();
  const b = await guestPays(x, 400, 2);
  assert.deepEqual(await feed(x), [[S.day(400), S.day(402)]]);
  assert.deepEqual((await blockedList(x)).data.slice().sort(), [S.day(400), S.day(401)]);
  const r = await guestCancel(b);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await feed(x), [], "the OTAs are told the nights are free again");
  const after = await blockedList(x);
  assert.deepEqual(after.data, []);
  assert.deepEqual(after.blocked, []);
  assert.equal(await owner(x, 400), null);
  assert.equal(await owner(x, 401), null);
  agreeFree(await sources(x, 400), "after a guest cancel");
});

test("host cancels: the same nights stay 'Not available' to the OTAs the whole time, as a host block", async () => {
  const x = await setup();
  const b = await guestPays(x, 410, 2);
  assert.deepEqual(await feed(x), [[S.day(410), S.day(412)]]);
  const r = await hostCancel(x, b);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await feed(x), [[S.day(410), S.day(412)]], "same dates, now carried by the block");
  const read = await blockedList(x);
  assert.deepEqual(read.data, [], "no longer a guest booking");
  assert.deepEqual(read.blocked.slice().sort(), [S.day(410), S.day(411)], "the host's calendar shows them as blocked");
  agreeTaken(await sources(x, 410), "after a host cancel");
  agreeTaken(await sources(x, 411), "after a host cancel (second night)");
});

test("the calendar wasn't updated: an OTA booking overlaps a paid stay, the host cancels it: every calendar still says taken, the clash clears, only Majestic reopens the nights", async () => {
  const x = await setup();
  const b = await guestPays(x, 420, 2); // nights 420, 421
  const conn = await connect(x, [ev("OTA1", 420, 422)]);
  const [imp] = await imports(x);
  assert.equal(imp.external.conflict && imp.external.conflict.kind, "paid_booking", "the clash is recorded against the paid stay");

  const r = await hostCancel(x, b, "dates_unavailable");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const closed = await Booking.findById(b._id).lean();
  assert.equal(closed.status, "cancelled");
  assert.equal(closed.paymentStatus, "refunded");
  assert.ok(!closed.needsAttention, "the review flag the clash raised is cleared by the close");
  const [blk] = await Booking.find({ propertyId: x.listing._id, action: "host", blockFor: b._id }).lean();
  assert.ok(blk, "a block took the nights over");
  assert.equal(await owner(x, 420), String(blk._id));
  assert.equal(await owner(x, 421), String(blk._id));

  // an ordinary poll leaves an unchanged OTA event alone (as it always did after any cancellation); the daily
  // full pass re-checks it: the Majestic stay is gone, so the clash is over. Nothing is stolen, nothing re-alerts.
  await engine.syncConnection(conn.id, { force: true });
  assert.equal(await owner(x, 420), String(blk._id), "a normal poll leaves the block in place");
  await engine.syncConnection(conn.id, { force: true, full: true });
  const imp2 = await Booking.findById(imp._id).lean();
  assert.equal(imp2.status, "confirmed", "the OTA booking is untouched");
  assert.ok(!(imp2.external.conflict && imp2.external.conflict.at), "the recorded clash is cleared");
  assert.equal(await owner(x, 420), String(blk._id), "the block still owns the nights");
  agreeTaken(await sources(x, 420), "after the host cancel and a sync");

  // the host cannot reopen them
  const hostTry = await unblock(x, 420);
  assert.equal(hostTry.status, 409, JSON.stringify(hostTry.body));
  assert.equal(hostTry.body.code, "HOST_CANCEL_BLOCK");
  assert.equal(await owner(x, 420), String(blk._id));

  // Majestic can: the live OTA booking takes the first night over in place (A9); the rest stays a cancellation block
  const adm = await unblock(x, 420, AT);
  assert.equal(adm.status, 200, JSON.stringify(adm.body));
  assert.equal(await owner(x, 420), String(imp._id), "handed to the live OTA booking, never free");
  const tailOwner = await owner(x, 421);
  const tail = await Booking.findById(tailOwner).lean();
  assert.equal(tail.action, "host");
  assert.equal(String(tail.blockFor), String(b._id), "the rest of the block is still a cancellation block");
  agreeTaken(await sources(x, 420), "the OTA booking holds the reopened night");

  // the OTA booking goes away: the reopened night is finally free, the rest is still closed
  const d = await H.api("POST", `/calendarSync/connections/${conn.id}/disconnect`, { token: x.hostToken, body: { acknowledge: true, releaseBlocks: true } });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(await owner(x, 420), null);
  assert.equal(await owner(x, 421), tailOwner);
  agreeTaken(await sources(x, 421), "the rest of the cancellation block");
  agreeFree(await sources(x, 420), "reopened and no OTA booking left");
});

test("an OTA booking that arrives AFTER a host cancellation shares the block's nights: no crash, no clash alert, the block keeps them", async () => {
  const x = await setup();
  const b = await guestPays(x, 430, 2);
  assert.equal((await hostCancel(x, b)).status, 200);
  const [blk] = await Booking.find({ propertyId: x.listing._id, action: "host", blockFor: b._id }).lean();
  const conn = await connect(x, [ev("LATE", 430, 432)]);
  const [imp] = await imports(x);
  assert.ok(imp, "the import was recorded");
  assert.ok(!(imp.external.conflict && imp.external.conflict.at), "a host block is shared, not a clash");
  assert.equal(await owner(x, 430), String(blk._id));
  assert.equal(await owner(x, 431), String(blk._id));
  await engine.syncConnection(conn.id, { force: true });
  assert.equal(await owner(x, 430), String(blk._id));
  agreeTaken(await sources(x, 430), "block + import");
});
