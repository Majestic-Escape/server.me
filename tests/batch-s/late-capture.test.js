// Money that arrives late or twice (owner rule 2026-11-30): a payment captured
// after the booking closed or after its checkout hold lapsed keeps the booking
// closed and its nights free, and is refunded in full exactly once, whichever
// path reports it (browser, webhook, redelivery) and in whatever order.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const Payment = () => require("../../models/Payment");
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

const MIN = 60_000;
let start = 400;
let seq = 0;
const CONFIRM_MAILS = [34, 35, 36, 8, 9, 42];
async function checkout(manual = false) {
  const L = await h.makeListing(HOST, { bookingType: { manual } });
  start += 4;
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(start), checkOut: h.day(start + 2) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  return { L, b, o };
}
const register = (o) => h.razorpay().__registerPayment({ id: `pay_late${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
const verify = (o, p) => h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
async function webhook(o, p, { at } = {}) {
  const body = JSON.stringify({ event: "payment.captured", created_at: Math.floor((at || Date.now()) / 1000), payload: { payment: { entity: p } } });
  const sig = crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_KEY).update(body).digest("hex");
  const res = await fetch(`${(await h.start()).baseUrl}/paymentforpayout/payout/update`, { method: "POST", headers: { "content-type": "application/json", "x-razorpay-signature": sig }, body });
  assert.equal(res.status, 200);
}
const refundsAt = (rpId) => [...h.razorpay().__mock.refunds.values()].filter((r) => r.payment_id === rpId && r.status !== "failed");
const get = (id) => Booking().findById(id).lean();
const settled = async (fn) => {
  for (let i = 0; i < 40; i++) {
    if (await fn()) return true;
    await h.sleep(50);
  }
  return false;
};
const tpls = () => h.sentEmails().map((m) => m.templateId).filter(Boolean);

test("browser reports a payment for a booking the admin cancelled meanwhile: stays cancelled, nights free, refunded once, guest told", async () => {
  const { L, b, o } = await checkout();
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  h.resetEmails();
  const p = register(o);
  const v = await verify(o, p);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.lateCapture, true);
  assert.equal(v.body.booking.status, "cancelled");
  assert.equal(v.body.refund.status, "processed");
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.paymentStatus, "refunded");
  assert.equal(await BookingNight().countDocuments({ propertyId: L._id }), 0, "nights stay free");
  assert.equal(refundsAt(p.id).length, 1);
  // what the site does next must not confirm anything
  assert.equal((await h.api("POST", "/booking/updateStatus", { token: GT, body: { bookingId: b._id } })).status, 409);
  assert.deepEqual(tpls().filter((t) => CONFIRM_MAILS.includes(t)), [], "no booking-confirmed or request-sent mail");
  const guest = h.sentEmails().filter((m) => m.recipientEmail === G.email);
  assert.equal(guest.length, 1);
  assert.match(guest[0].params.message, /already been cancelled/);
  assert.match(guest[0].params.message, /refunded ₹/);
  // the guest picker and the ledger agree: bookable again
  const r = await h.api("POST", "/booking/", { token: h.userToken(await h.makeUser()), body: h.bookingBody(L, { checkIn: h.day(start), checkOut: h.day(start + 1) }) });
  assert.equal(r.status, 201, "another guest can book those nights");
});

test("the webhook reports it (tab closed), then redelivers, then the browser comes back: one refund, one guest mail", async () => {
  const { b, o } = await checkout(true);
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  h.resetEmails();
  const p = register(o);
  await webhook(o, p);
  assert.ok(await settled(async () => refundsAt(p.id).length === 1 && h.sentEmails().some((m) => m.recipientEmail === G.email)), "refunded and told in the background");
  await webhook(o, p);
  const v = await verify(o, p);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  await h.sleep(200);
  assert.equal(refundsAt(p.id).length, 1, "exactly one refund");
  assert.equal(h.sentEmails().filter((m) => m.recipientEmail === G.email).length, 1, "the guest is told once");
  assert.equal((await get(b._id)).status, "cancelled");
  assert.deepEqual(tpls().filter((t) => CONFIRM_MAILS.includes(t)), []);
});

test("payment captured after the checkout hold lapsed: closed as expired and refunded, even though the nights are still free", async () => {
  const { L, b, o } = await checkout();
  await Booking().updateOne({ _id: b._id }, { $set: { holdExpiresAt: new Date(Date.now() - 10 * MIN) } });
  const p = register(o);
  await webhook(o, p, { at: Date.now() });
  assert.ok(await settled(async () => refundsAt(p.id).length === 1));
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.closedReason, "hold_expired");
  assert.equal(await BookingNight().countDocuments({ propertyId: L._id }), 0);
});

test("captured inside the hold but reported late: the booking goes ahead normally", async () => {
  const { b, o } = await checkout();
  await Booking().updateOne({ _id: b._id }, { $set: { holdExpiresAt: new Date(Date.now() - 10 * MIN) } });
  const p = register(o);
  await webhook(o, p, { at: Date.now() - 20 * MIN }); // Razorpay captured it while the hold stood
  const bk = await get(b._id);
  assert.equal(bk.status, "confirmed");
  assert.equal(bk.paymentStatus, "paid");
  assert.equal(refundsAt(p.id).length, 0);
});

test("a payment on an order we had retired is recorded and refunded; the booking paid through its live order is untouched", async () => {
  const { b, o: retired } = await checkout();
  await Payment().updateOne({ orderId: retired.id }, { $set: { status: "failed" } }); // retired (create-order does this on a price change)
  const live = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  assert.notEqual(live.id, retired.id);
  const good = register(live);
  assert.equal((await verify(live, good)).status, 200);
  const stray = register(retired);
  await webhook(retired, stray);
  assert.ok(await settled(async () => refundsAt(stray.id).length === 1), "the stray payment is refunded");
  const bk = await get(b._id);
  assert.equal(bk.status, "confirmed");
  assert.equal(bk.paymentStatus, "paid", "the stay stands on its live payment");
  assert.equal(refundsAt(good.id).length, 0);
});
