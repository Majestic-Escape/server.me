// Closing a booking (owner rules 2026-11-30): one conditional status change
// decides the outcome, then the nights are released and any refund owed is
// settled (services/refunds.js). Request expiry, guest withdrawal and the
// races between them and the host's answer: exactly one outcome.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const Payment = () => require("../../models/Payment");
const BookingNight = () => require("../../models/BookingNight");
const maintenance = () => require("../../services/bookingMaintenance");

let G, GT, HOST, HT, AT;
test.before(async () => {
  await h.start();
  G = await h.makeUser({ firstName: "Priya", lastName: "Guestlast" });
  GT = h.userToken(G);
  HOST = await h.makeUser({ role: "host", firstName: "Rahul", lastName: "Hostlast" });
  HT = h.userToken(HOST);
  AT = h.adminToken(await h.makeAdmin());
});
test.after(async () => h.stop());

const MIN = 60_000;
const rzp = () => h.razorpay().__mock;
let start = 300;
let seq = 0;
async function paid({ manual = true, policy = { moderate: true }, startsIn, nights = 2 } = {}) {
  const L = await h.makeListing(HOST, { bookingType: { manual }, cancellationType: policy });
  const from = startsIn !== undefined ? startsIn : (start += 4);
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + nights) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  const p = h.razorpay().__registerPayment({ id: `pay_cl${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  const v = await h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal((await h.api("POST", "/booking/updateStatus", { token: GT, body: { bookingId: b._id } })).status, 200);
  return { L, b, rp: p, amount: o.amount };
}
const get = (id) => Booking().findById(id).lean();
const refundsAt = (rpId) => [...rzp().refunds.values()].filter((r) => r.payment_id === rpId && r.status !== "failed");
const nights = (id) => BookingNight().countDocuments({ bookingId: id });
const mailsTo = (email) => h.sentEmails().filter((m) => m.recipientEmail === email);
const withdraw = (b) => h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: b._id, expectStatus: "pending" } });
const accept = (b) => h.api("PATCH", "/booking/host/confirm", { token: HT, body: { bookingId: b._id } });

// ---------------------------------------------------------------------------
test("a request gets a response deadline when it is paid: 24 h, reminder 12 h before", async () => {
  const before = Date.now();
  const { b } = await paid({ manual: true });
  const bk = await get(b._id);
  assert.equal(bk.status, "pending");
  const ms = new Date(bk.requestExpiresAt).getTime() - before;
  assert.ok(ms > 23.9 * 60 * MIN && ms < 24.1 * 60 * MIN, `deadline ${bk.requestExpiresAt}`);
  assert.ok(Math.abs(new Date(bk.requestRemindAt).getTime() - (new Date(bk.requestExpiresAt).getTime() - 12 * 60 * MIN)) < 2000);
  const instant = await paid({ manual: false });
  assert.equal((await get(instant.b._id)).requestExpiresAt, undefined, "instant bookings have no deadline");
});

test("the guest withdraws an unaccepted request: full refund even inside the policy window (strict too)", async () => {
  const { b, rp, amount } = await paid({ manual: true, policy: { strict: true }, startsIn: 2 });
  h.resetEmails();
  const r = await withdraw(b);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refunded, true);
  assert.equal(r.body.refund.status, "processed");
  assert.equal(r.body.refund.amount, amount / 100);
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.closedReason, "request_withdrawn");
  assert.equal(bk.paymentStatus, "refunded");
  assert.equal(await nights(b._id), 0, "nights free");
  assert.equal(refundsAt(rp.id).length, 1);
  const g = mailsTo(G.email);
  assert.equal(g.length, 1);
  assert.match(g[0].params.refundText, /refunded ₹/);
});

test("a confirmed stay cancelled by the guest refunds exactly per the published policy", async () => {
  const early = await paid({ manual: false, policy: { flexible: true } });
  let r = await h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: early.b._id, expectStatus: "confirmed" } });
  assert.equal(r.body.refunded, true);
  assert.equal((await get(early.b._id)).closedReason, "guest_cancelled");
  const strict = await paid({ manual: false, policy: { strict: true } });
  h.resetEmails();
  r = await h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: strict.b._id } });
  assert.equal(r.status, 200);
  assert.equal(r.body.refunded, false);
  assert.equal(r.body.refund, null);
  assert.equal(refundsAt(strict.rp.id).length, 0);
  assert.match(mailsTo(G.email)[0].params.refundText, /No refund is due/);
});

test("a refund that fails while cancelling: the booking still closes, the refund stays owed, the guest is told and later followed up", async () => {
  const { b, rp } = await paid({ manual: false, policy: { flexible: true } });
  h.resetEmails();
  rzp().fail.paymentsRefund = true;
  let r;
  try {
    r = await h.api("PATCH", "/booking/host/terminate", { token: HT, body: { bookingId: b._id } });
  } finally {
    rzp().fail.paymentsRefund = false;
  }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refunded, false);
  assert.equal(r.body.refund.status, "owed");
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.equal(await nights(b._id), 0, "the nights are free although the money is not back yet");
  assert.match(mailsTo(G.email)[0].params.refundText, /owed a full refund/);
  h.resetEmails();
  await maintenance().run({ now: new Date(Date.now() + 20 * MIN) });
  assert.equal(refundsAt(rp.id).length, 1);
  assert.equal(mailsTo(G.email).length, 1, "follow-up: the refund went out");
});

test("host declines, host cancels and admin cancels all refund in full; a replay is refused", async () => {
  for (const [path, token, status, reason, manual] of [
    ["/booking/host/cancel", HT, "rejected", "host_declined", true],
    ["/booking/host/terminate", HT, "cancelled", "host_cancelled", false],
    ["/booking/admin/cancel", AT, "cancelled", "admin_cancelled", false],
  ]) {
    const { b, rp } = await paid({ manual });
    const r = await h.api("PATCH", path, { token, body: { bookingId: b._id } });
    assert.equal(r.status, 200, `${path} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.refunded, true);
    const bk = await get(b._id);
    assert.equal(bk.status, status);
    assert.equal(bk.closedReason, reason);
    assert.equal(refundsAt(rp.id).length, 1);
    assert.equal((await h.api("PATCH", path, { token, body: { bookingId: b._id } })).status, 409);
    assert.equal(refundsAt(rp.id).length, 1, "never refunded twice");
  }
});

test("a click based on an out-of-date screen is refused, never applied to the new state", async () => {
  const { b } = await paid({ manual: true });
  assert.equal((await accept(b)).status, 200);
  const r = await withdraw(b); // the guest still saw "pending"
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "BOOKING_CHANGED");
  assert.equal((await get(b._id)).status, "confirmed");
});

// ---------------------------------------------------------------------------
// Races: one outcome, one refund, one family of mails
// ---------------------------------------------------------------------------
const flows = (bk) => new Set((bk.notifications.sent || []).map((k) => k.split(":")[0]));
test("host accepts while the guest withdraws: exactly one wins", async () => {
  for (let i = 0; i < 6; i++) {
    const { b, rp } = await paid({ manual: true });
    // alternate which request starts first
    const [a, w] = i % 2 ? await Promise.all([accept(b), withdraw(b)]) : (await Promise.all([withdraw(b), accept(b)])).reverse();
    const bk = await get(b._id);
    const won = [a.status, w.status].filter((s) => s === 200).length;
    assert.equal(won, 1, JSON.stringify([a.body, w.body]));
    if (bk.status === "confirmed") {
      assert.equal(refundsAt(rp.id).length, 0);
      assert.ok(!flows(bk).has("user-terminated"));
    } else {
      assert.equal(bk.closedReason, "request_withdrawn");
      assert.equal(refundsAt(rp.id).length, 1);
      assert.ok(!flows(bk).has("confirmed"), "no acceptance mails for a withdrawn request");
    }
  }
});

test("host accepts while the request expires, and the guest withdraws while it expires: exactly one wins", async () => {
  for (let i = 0; i < 4; i++) {
    const { b, rp } = await paid({ manual: true });
    await Booking().updateOne({ _id: b._id }, { $set: { requestExpiresAt: new Date(Date.now() + 150) } });
    await h.sleep(160);
    const [a] = await Promise.all([accept(b), maintenance().run({ now: new Date() })]);
    const bk = await get(b._id);
    assert.equal(bk.status, "cancelled", "past the deadline the host can no longer accept");
    assert.equal(bk.closedReason, "request_expired");
    assert.equal(a.status, 409);
    assert.equal(refundsAt(rp.id).length, 1);
  }
  for (let i = 0; i < 4; i++) {
    const { b, rp } = await paid({ manual: true });
    await Booking().updateOne({ _id: b._id }, { $set: { requestExpiresAt: new Date(Date.now() - 1000) } });
    const [w] = await Promise.all([withdraw(b), maintenance().run({ now: new Date() })]);
    const bk = await get(b._id);
    assert.equal(bk.status, "cancelled");
    assert.ok(["request_withdrawn", "request_expired"].includes(bk.closedReason));
    assert.equal(refundsAt(rp.id).length, 1, "one refund whoever wins");
    assert.ok([200, 409].includes(w.status));
  }
});

test("host declines while the guest withdraws: one outcome, one refund", async () => {
  for (let i = 0; i < 4; i++) {
    const { b, rp } = await paid({ manual: true });
    const [d, w] = await Promise.all([h.api("PATCH", "/booking/host/cancel", { token: HT, body: { bookingId: b._id, expectStatus: "pending" } }), withdraw(b)]);
    assert.equal([d.status, w.status].filter((s) => s === 200).length, 1, JSON.stringify([d.body, w.body]));
    assert.equal(refundsAt(rp.id).length, 1);
  }
});

// ---------------------------------------------------------------------------
// Expiry and reminders
// ---------------------------------------------------------------------------
test("an unanswered request expires: closed, nights free everywhere, full refund, everyone told once", async () => {
  const { L, b, rp } = await paid({ manual: true });
  const day = new Date(b.checkIn).toISOString().slice(0, 10);
  assert.ok((await h.api("GET", `/booking/check-dates/${L._id}`)).body.data.includes(day));
  await Booking().updateOne({ _id: b._id }, { $set: { requestExpiresAt: new Date(Date.now() - 1000) } });
  h.resetEmails();
  const out = await maintenance().run({ now: new Date() });
  assert.equal(out.expired.expired, 1, JSON.stringify(out));
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.closedReason, "request_expired");
  assert.equal(refundsAt(rp.id).length, 1);
  assert.ok(!(await h.api("GET", `/booking/check-dates/${L._id}`)).body.data.includes(day), "guest picker: free");
  assert.ok(!(await h.api("GET", `/booking/blocked-dates/${L._id}`, { token: HT })).body.data.includes(day), "host calendar: free");
  assert.equal(await nights(b._id), 0, "ledger (dated search): free");
  const guest = mailsTo(G.email);
  const host = mailsTo(HOST.email);
  assert.equal(guest.length, 1);
  assert.match(guest[0].params.message, /expired/);
  assert.match(guest[0].params.message, /refunded ₹/);
  assert.equal(host.length, 1);
  assert.match(host[0].params.message, /expired/);
  h.resetEmails();
  await maintenance().run({ now: new Date(Date.now() + 60 * MIN) });
  assert.equal(mailsTo(G.email).length + mailsTo(HOST.email).length, 0, "nobody told twice");
  // the host cannot accept it any more
  assert.equal((await accept(b)).status, 409);
});

test("the host is reminded once before the deadline", async () => {
  const { b } = await paid({ manual: true });
  await Booking().updateOne({ _id: b._id }, { $set: { requestRemindAt: new Date(Date.now() - 1000) } });
  h.resetEmails();
  await maintenance().run({ now: new Date() });
  await maintenance().run({ now: new Date() });
  const host = mailsTo(HOST.email);
  assert.equal(host.length, 1, JSON.stringify(h.sentEmails().map((m) => m.recipientEmail)));
  assert.match(host[0].params.message, /respond/i);
  assert.equal((await get(b._id)).status, "pending");
});

test("requests paid before this change (no deadline) are never expired automatically", async () => {
  const { b, rp } = await paid({ manual: true });
  await Booking().updateOne({ _id: b._id }, { $unset: { requestExpiresAt: 1, requestRemindAt: 1 } });
  await maintenance().run({ now: new Date(Date.now() + 30 * 24 * 60 * MIN) });
  assert.equal((await get(b._id)).status, "pending");
  assert.equal(refundsAt(rp.id).length, 0, "no live refund without a human");
});
