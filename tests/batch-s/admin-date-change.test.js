// Admin date changes (owner rules 2026-11-30): a change that would change what
// the guest paid is refused with the reason (no partial charge or refund here);
// a change that keeps the total moves the nights and tells the guest, the host
// and the admins the new dates. A mail failure never turns a done change into an error.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const BookingNight = () => require("../../models/BookingNight");

let G, GT, HOST, AT;
test.before(async () => {
  await h.start();
  G = await h.makeUser({ firstName: "Priya", lastName: "Guestlast" });
  GT = h.userToken(G);
  HOST = await h.makeUser({ role: "host", firstName: "Rahul", lastName: "Hostlast" });
  AT = h.adminToken(await h.makeAdmin());
});
test.after(async () => h.stop());

const mdy = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${m}/${d}/${y}`;
};
const move = (b, from, to, extra = "") => h.api("POST", `/booking/admin-modify?bookingId=${b._id}&from=${encodeURIComponent(mdy(from))}&to=${encodeURIComponent(mdy(to))}&guest=2&adults=2${extra}`, { token: AT });
let start = 500;
let seq = 0;
async function paid(over = {}) {
  const L = await h.makeListing(HOST, { bookingType: { manual: false }, title: "Sea View Villa", ...over });
  start += 10;
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(start), checkOut: h.day(start + 2) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  const p = h.razorpay().__registerPayment({ id: `pay_mv${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  assert.equal((await h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } })).status, 200);
  return { L, b };
}
const nightsOf = async (id) => (await BookingNight().find({ bookingId: id }).lean()).map((r) => r.date.toISOString().slice(0, 10)).sort();

test("same number of nights: moved, and guest, host and admins get the new dates", async () => {
  const { b } = await paid();
  h.resetEmails();
  const r = await move(b, h.day(start + 5), h.day(start + 7));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await nightsOf(b._id), [h.day(start + 5), h.day(start + 6)]);
  const sent = h.sentEmails();
  const guest = sent.find((m) => m.recipientEmail === G.email);
  const host = sent.find((m) => m.recipientEmail === HOST.email);
  assert.ok(guest && host, JSON.stringify(sent.map((m) => m.recipientEmail)));
  for (const m of [guest, host]) {
    assert.match(m.params.message, /Sea View Villa/);
    assert.match(m.params.message, /new dates/i);
    assert.ok(!m.params.firstName || m.params.firstName !== "Ad");
  }
  const admins = sent.filter((m) => m.templateId === 40);
  assert.equal(admins.length, require("../../services/attention").alertEmails().length);
  for (const k of ["bookingId", "propertyTitle", "from", "to", "userName"]) assert.ok(admins[0].params[k], `admin mail has ${k}`);
});

test("a change that would change the price is refused with the reason; nothing moves, nobody is mailed", async () => {
  const { b } = await paid();
  const before = await nightsOf(b._id);
  h.resetEmails();
  const r = await move(b, h.day(start), h.day(start + 3)); // 2 nights → 3
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "PRICE_WOULD_CHANGE");
  assert.match(r.body.message, /₹/);
  assert.ok(r.body.currentTotal > 0 && r.body.newTotal > r.body.currentTotal);
  assert.deepEqual(await nightsOf(b._id), before);
  assert.equal(h.sentEmails().length, 0);
  // a different listing at another price: same answer
  const other = await h.makeListing(HOST, { basePrice: 12000 });
  const r2 = await move(b, h.day(start), h.day(start + 2), `&property=${other._id}`);
  assert.equal(r2.status, 409);
  assert.equal(r2.body.code, "PRICE_WOULD_CHANGE");
});

test("moving to another host's listing at the same price makes that host the booking's host", async () => {
  const { b } = await paid();
  const host2 = await h.makeUser({ role: "host" });
  const L2 = await h.makeListing(host2, { bookingType: { manual: false } });
  const r = await move(b, h.day(start + 20), h.day(start + 22), `&property=${L2._id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const bk = await Booking().findById(b._id).lean();
  assert.equal(String(bk.propertyId), String(L2._id));
  assert.equal(String(bk.hostId), String(host2._id), "the payout follows the listing");
});

test("closed bookings, unpaid holds and too many guests are refused", async () => {
  const { b } = await paid();
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  let r = await move(b, h.day(start + 5), h.day(start + 7));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "BOOKING_CLOSED");
  const L = await h.makeListing(HOST);
  const hold = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(600), checkOut: h.day(602) }) })).body.data;
  r = await move(hold, h.day(610), h.day(612));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "NOT_PAID");
  const { b: b2 } = await paid();
  r = await h.api("POST", `/booking/admin-modify?bookingId=${b2._id}&from=${encodeURIComponent(mdy(h.day(start)))}&to=${encodeURIComponent(mdy(h.day(start + 2)))}&guest=9&adults=9`, { token: AT });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "OVER_CAPACITY");
});

test("the change stands even if the mails fail", async () => {
  const { b } = await paid();
  const notify = require("../../services/bookingNotifications");
  const original = notify.notifyDatesChanged;
  notify.notifyDatesChanged = async () => {
    throw new Error("mail provider down");
  };
  try {
    const r = await move(b, h.day(start + 3), h.day(start + 5));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.notified, false);
  } finally {
    notify.notifyDatesChanged = original;
  }
  assert.deepEqual(await nightsOf(b._id), [h.day(start + 3), h.day(start + 4)]);
});
