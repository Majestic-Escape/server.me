// Refund engine (services/refunds.js): a refund owed is recorded once on the
// captured payment and settled until done — never twice, never silently.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const Payment = () => require("../../models/Payment");
const refunds = () => require("../../services/refunds");

let G, GT, HOST;
test.before(async () => {
  await h.start();
  G = await h.makeUser({ firstName: "Priya", lastName: "Guestlast" });
  GT = h.userToken(G);
  HOST = await h.makeUser({ role: "host", firstName: "Rahul", lastName: "Hostlast" });
});
test.after(async () => h.stop());

const rzp = () => h.razorpay().__mock;
const MIN = 60_000;
let start = 200;
let seq = 0;
// A paid, instant booking whose payment row is returned (money captured).
async function paidBooking() {
  const L = await h.makeListing(HOST, { bookingType: { manual: false } });
  start += 5;
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(start), checkOut: h.day(start + 2) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  const p = h.razorpay().__registerPayment({ id: `pay_rf${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  const v = await h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  // closed by someone (the closing flows are tested elsewhere): the refund is owed
  await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled", closedReason: "admin_cancelled", closedAt: new Date() } });
  return { booking: b, payment: await Payment().findOne({ orderId: o.id }), rp: p };
}
const gatewayRefundsFor = (paymentId) => [...rzp().refunds.values()].filter((r) => r.payment_id === paymentId);
const opsAlerts = (needle) => h.sentEmails().filter((m) => m.kind === "notification" && JSON.stringify(m).includes(needle));

test("an owed refund is settled once: Razorpay refund recorded on the payment and the booking", async () => {
  const { booking, payment, rp } = await paidBooking();
  const owed = await refunds().owe(payment._id, { reason: "admin_cancelled" });
  assert.equal(owed.status, "owed");
  assert.equal(owed.amountPaise, payment.amount);
  const r = await refunds().settle(payment._id);
  assert.equal(r.status, "processed");
  const p = await Payment().findById(payment._id).lean();
  assert.equal(p.status, "refunded");
  assert.equal(p.refundDue.status, "processed");
  assert.ok(p.refundId && p.refundAmount === payment.amount);
  const b = await Booking().findById(booking._id).lean();
  assert.equal(b.paymentStatus, "refunded");
  assert.equal(b.refundAmount, payment.amount / 100);
  // settling again, or owing again, changes nothing and calls nobody
  await refunds().owe(payment._id, { reason: "guest_cancelled" });
  await refunds().settle(payment._id);
  assert.equal(gatewayRefundsFor(rp.id).length, 1);
  assert.equal((await Payment().findById(payment._id).lean()).refundDue.reason, "admin_cancelled", "the first decision is kept");
});

test("a failed attempt keeps the refund owed, alerts ops once, and the sweep completes it and tells the guest", async () => {
  const { payment, rp, booking } = await paidBooking();
  await refunds().owe(payment._id, { reason: "admin_cancelled" });
  h.resetEmails();
  rzp().fail.paymentsRefund = true;
  let r;
  try {
    r = await refunds().settle(payment._id);
  } finally {
    rzp().fail.paymentsRefund = false;
  }
  assert.equal(r.status, "owed");
  let p = await Payment().findById(payment._id).lean();
  assert.equal(p.status, "paid", "money still with us");
  assert.equal(p.refundDue.attempts, 1);
  assert.match(p.refundDue.lastError, /refund failed/);
  assert.ok(p.refundDue.nextAttemptAt > new Date(Date.now() + 10 * MIN), "next try is scheduled, not immediate");
  assert.equal(opsAlerts(`Refund failed for booking ${booking._id}`).length, require("../../services/attention").alertEmails().length);
  // the cancellation mail told the guest it is owed (what the closing flows do)
  await refunds().noteTold(payment._id, "owed");
  // not due yet: the sweep leaves it alone
  h.resetEmails();
  await refunds().sweep({ now: new Date() });
  assert.equal(gatewayRefundsFor(rp.id).length, 0);
  // due: the sweep refunds it and tells the guest, once
  await refunds().sweep({ now: new Date(Date.now() + 20 * MIN) });
  p = await Payment().findById(payment._id).lean();
  assert.equal(p.refundDue.status, "processed");
  assert.equal(gatewayRefundsFor(rp.id).length, 1);
  const aboutThis = () => h.sentEmails().filter((m) => m.recipientEmail === G.email && m.params.message.includes(String(booking._id)));
  const told = aboutThis();
  assert.equal(told.length, 1, JSON.stringify(h.sentEmails()));
  assert.match(told[0].params.message, /refunded/i);
  await refunds().sweep({ now: new Date(Date.now() + 40 * MIN) });
  assert.equal(aboutThis().length, 1, "the guest is told once");
});

test("a refund Razorpay already made (we crashed before recording it) is found, never repeated", async () => {
  const { payment, rp } = await paidBooking();
  await refunds().owe(payment._id, { reason: "admin_cancelled" });
  // the gateway call went through, our write never happened
  await h.razorpay().payments.refund(rp.id, { amount: payment.amount, speed: "optimum" });
  const r = await refunds().settle(payment._id);
  assert.equal(r.status, "processed");
  assert.equal(gatewayRefundsFor(rp.id).length, 1, "no second refund");
  assert.equal((await Payment().findById(payment._id).lean()).status, "refunded");
});

test("two settles at the same time make one Razorpay refund", async () => {
  const { payment, rp } = await paidBooking();
  await refunds().owe(payment._id, { reason: "admin_cancelled" });
  const out = await Promise.all([refunds().settle(payment._id), refunds().settle(payment._id), refunds().settle(payment._id)]);
  assert.equal(gatewayRefundsFor(rp.id).length, 1, JSON.stringify(out));
  assert.equal((await Payment().findById(payment._id).lean()).refundDue.status, "processed");
});

test("a pending refund is followed to processed; one the bank fails is owed again and re-issued", async () => {
  const { payment, rp } = await paidBooking();
  await refunds().owe(payment._id, { reason: "admin_cancelled" });
  rzp().refundStatus = "pending";
  try {
    assert.equal((await refunds().settle(payment._id)).status, "pending");
  } finally {
    rzp().refundStatus = "processed";
  }
  const first = gatewayRefundsFor(rp.id)[0];
  rzp().refunds.get(first.id).status = "failed"; // the bank bounced it
  h.resetEmails();
  await refunds().sweep({ now: new Date(Date.now() + 2 * 60 * MIN) });
  let p = await Payment().findById(payment._id).lean();
  assert.equal(p.refundDue.status, "owed", "failed at the bank: owed again");
  assert.equal(p.status, "paid");
  assert.ok(opsAlerts(String(payment.bookingId)).length > 0, "ops told");
  await refunds().sweep({ now: new Date(Date.now() + 4 * 60 * MIN) });
  p = await Payment().findById(payment._id).lean();
  assert.equal(p.refundDue.status, "processed");
  const live = gatewayRefundsFor(rp.id).filter((r) => r.status !== "failed");
  assert.equal(live.length, 1);
  assert.equal(live[0].amount, payment.amount, "refunded exactly once in total");
});

test("an unresolved refund alerts ops at most once a day", async () => {
  const { payment } = await paidBooking();
  await refunds().owe(payment._id, { reason: "admin_cancelled", now: new Date(Date.now() - 25 * 60 * MIN) });
  rzp().fail.paymentsRefund = true;
  try {
    h.resetEmails();
    await refunds().sweep({ now: new Date() });
    const n1 = opsAlerts("still owed").length;
    assert.ok(n1 > 0, "a day without settling: ops reminded");
    await refunds().sweep({ now: new Date(Date.now() + 60 * MIN) });
    assert.equal(opsAlerts("still owed").length, n1, "not again within the day");
    await refunds().sweep({ now: new Date(Date.now() + 25 * 60 * MIN) });
    assert.ok(opsAlerts("still owed").length > n1, "again the next day");
  } finally {
    rzp().fail.paymentsRefund = false;
  }
});

test("an admin can mark a refund as settled outside the system; retries stop", async () => {
  const { payment, rp } = await paidBooking();
  await refunds().owe(payment._id, { reason: "admin_cancelled" });
  const d = await refunds().dismiss(payment._id, { by: "admin-x", note: "bank transfer" });
  assert.equal(d.status, "dismissed");
  await refunds().sweep({ now: new Date(Date.now() + 48 * 60 * MIN) });
  assert.equal(gatewayRefundsFor(rp.id).length, 0);
});
