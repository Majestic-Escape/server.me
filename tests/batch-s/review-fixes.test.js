// Fixes from the adversarial review (2026-11-30): each test pins one finding
// that was verified in the code before it was fixed.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const BookingNight = () => require("../../models/BookingNight");
const Payment = () => require("../../models/Payment");
const refunds = () => require("../../services/refunds");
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
let start = 800;
let seq = 0;
async function checkout({ manual = false, policy = { flexible: true }, startsIn, nights = 2 } = {}) {
  const L = await h.makeListing(HOST, { bookingType: { manual }, cancellationType: policy });
  const from = startsIn !== undefined ? startsIn : (start += 4);
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + nights) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  return { L, b, o, from };
}
async function pay(o) {
  const p = h.razorpay().__registerPayment({ id: `pay_rv${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  const v = await h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
  return { p, v };
}
async function paid(opts) {
  const c = await checkout(opts);
  const { p, v } = await pay(c.o);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return { ...c, rp: p };
}
async function webhook(p, { at } = {}) {
  const body = JSON.stringify({ event: "payment.captured", created_at: Math.floor((at || Date.now()) / 1000), payload: { payment: { entity: p } } });
  const sig = crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_KEY).update(body).digest("hex");
  return fetch(`${(await h.start()).baseUrl}/paymentforpayout/payout/update`, { method: "POST", headers: { "content-type": "application/json", "x-razorpay-signature": sig }, body });
}
const refundsAt = (rpId) => [...rzp().refunds.values()].filter((r) => r.payment_id === rpId && r.status !== "failed");
const get = (id) => Booking().findById(id).lean();

// ---------------------------------------------------------------------------
// Refund engine
// ---------------------------------------------------------------------------
test("'mark settled' is refused while a refund attempt holds the payment (it could pay the guest twice)", async () => {
  const { b, rp } = await paid();
  await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled" } });
  const pay = await Payment().findOne({ paymentId: rp.id });
  await refunds().owe(pay._id, { reason: "admin_cancelled" });
  await Payment().updateOne({ _id: pay._id }, { $set: { "refundDue.lockedUntil": new Date(Date.now() + 4 * MIN), "refundDue.lockToken": "someone-else" } });
  const busy = await refunds().dismiss(pay._id, { by: "admin", note: "bank transfer" });
  assert.equal(busy.busy, true);
  assert.equal((await Payment().findById(pay._id).lean()).refundDue.status, "owed");
  await Payment().updateOne({ _id: pay._id }, { $set: { "refundDue.lockedUntil": null } });
  assert.equal((await refunds().dismiss(pay._id, { by: "admin", note: "bank transfer" })).status, "dismissed");
});

test("a close interrupted before its refund was recorded is finished by maintenance", async () => {
  const { b, rp } = await paid();
  const original = refunds().owe;
  refunds().owe = async () => {
    throw new Error("simulated crash after the close");
  };
  let r;
  try {
    r = await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } });
  } finally {
    refunds().owe = original;
  }
  // the cancel stands (the caller is told the refund is being checked), the refund is finished later
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refundUnclear, true);
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.refundDecision, "full", "the decision was recorded with the close");
  assert.equal(bk.closeSettledAt, undefined, "not finished yet");
  assert.equal(refundsAt(rp.id).length, 0);
  await maintenance().run({ now: new Date(Date.now() + 10 * MIN) });
  assert.equal(refundsAt(rp.id).length, 1, "refunded by the reconciler");
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id }), 0);
});

test("a refund the bank keeps returning is re-issued with backoff and stopped after 3 returns", async () => {
  const { b, rp } = await paid();
  await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled" } });
  const pay = await Payment().findOne({ paymentId: rp.id });
  await refunds().owe(pay._id, { reason: "admin_cancelled" });
  await refunds().noteTold(pay._id, "processed");
  let now = Date.now();
  for (let i = 1; i <= 3; i++) {
    rzp().refundStatus = "pending";
    try {
      now += 13 * 60 * MIN;
      await refunds().sweep({ now: new Date(now) });
    } finally {
      rzp().refundStatus = "processed";
    }
    const current = await Payment().findById(pay._id).lean();
    assert.equal(current.refundDue.status, "pending", `attempt ${i} accepted`);
    rzp().refunds.get(current.refundId).status = "failed";
    now += 60 * MIN;
    await refunds().sweep({ now: new Date(now) });
    const after = await Payment().findById(pay._id).lean();
    assert.equal(after.refundDue.status, "owed");
    assert.equal(after.refundDue.bounces, i);
    assert.equal(after.refundDue.guestToldStatus, "owed", "the guest will hear when it does go out");
    if (i < 3) assert.ok(after.refundDue.nextAttemptAt > new Date(now), "backed off, not immediate");
    else assert.equal(after.refundDue.nextAttemptAt, null, "a person decides after 3 returns");
  }
  const issued = [...rzp().refunds.values()].filter((r) => r.payment_id === rp.id).length;
  await refunds().sweep({ now: new Date(now + 48 * 60 * MIN) });
  assert.equal([...rzp().refunds.values()].filter((r) => r.payment_id === rp.id).length, issued, "no fourth fee");
});

test("Razorpay refusing a refund because another one already covers it is recorded as done, not as a failure", async () => {
  const { b, rp } = await paid();
  await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled" } });
  const pay = await Payment().findOne({ paymentId: rp.id });
  await refunds().owe(pay._id, { reason: "admin_cancelled" });
  const realRefund = h.razorpay().payments.refund;
  h.razorpay().payments.refund = async (id, opts) => {
    await realRefund(id, opts); // a parallel attempt's refund lands...
    throw Object.assign(new Error("The total refund amount is greater than the refund payment amount"), { statusCode: 400 }); // ...and ours is refused
  };
  h.resetEmails();
  try {
    const r = await refunds().settle(pay._id);
    assert.equal(r.status, "processed");
  } finally {
    h.razorpay().payments.refund = realRefund;
  }
  assert.equal(h.sentEmails().filter((m) => /Refund failed/.test(JSON.stringify(m))).length, 0, "no false alarm");
});

test("a booking row that missed its 'refunded' update is re-synced by the sweep", async () => {
  const { b, rp } = await paid();
  await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled" } });
  const pay = await Payment().findOne({ paymentId: rp.id });
  await refunds().owe(pay._id, { reason: "admin_cancelled" });
  const B = Booking();
  const original = B.updateOne.bind(B);
  B.updateOne = function (filter, update, ...rest) {
    if (update && update.$set && update.$set.paymentStatus === "refunded") return Promise.reject(new Error("simulated write failure"));
    return original(filter, update, ...rest);
  };
  try {
    assert.equal((await refunds().settle(pay._id)).status, "processed", "the cancel does not fail");
  } finally {
    B.updateOne = original;
  }
  assert.equal((await get(b._id)).paymentStatus, "paid");
  await refunds().sweep({ now: new Date() });
  assert.equal((await get(b._id)).paymentStatus, "refunded");
});

test("an immediate 'failed' refund answer is a failed attempt, never recorded as started", async () => {
  const { b, rp } = await paid();
  await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled" } });
  const pay = await Payment().findOne({ paymentId: rp.id });
  await refunds().owe(pay._id, { reason: "admin_cancelled" });
  rzp().refundStatus = "failed";
  try {
    assert.equal((await refunds().settle(pay._id)).status, "owed");
  } finally {
    rzp().refundStatus = "processed";
  }
  assert.equal((await Payment().findById(pay._id).lean()).status, "paid");
});

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------
test("a webhook that hits a passing database error answers non-2xx, so Razorpay delivers it again", async () => {
  const { b, o } = await checkout();
  const p = h.razorpay().__registerPayment({ id: `pay_rv${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  const P = Payment();
  const original = P.findOneAndUpdate.bind(P);
  let once = true;
  P.findOneAndUpdate = function (...args) {
    if (once) {
      once = false;
      return { exec: () => Promise.reject(new Error("simulated primary step-down")), then: (res, rej) => Promise.reject(new Error("simulated primary step-down")).then(res, rej) };
    }
    return original(...args);
  };
  let first;
  try {
    first = await webhook(p);
  } finally {
    P.findOneAndUpdate = original;
  }
  assert.equal(first.status, 500, "Razorpay will retry");
  assert.equal((await webhook(p)).status, 200);
  assert.equal((await get(b._id)).paymentStatus, "paid", "recorded on redelivery");
});

test("a payment for an order this system never created is ignored with 200 (no retry storm)", async () => {
  const stray = { id: `pay_rv${++seq}`, order_id: "order_not_ours", amount: 5000, currency: "INR", status: "captured", method: "upi", entity: "payment" };
  assert.equal((await webhook(stray)).status, 200);
});

test("verifying a payment again after it was refunded is a no-op, not an error", async () => {
  const { b, o } = await checkout();
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  const { p, v } = await pay(o);
  assert.equal(v.body.lateCapture, true);
  h.razorpay().__mock.payments.get(p.id).status = "refunded"; // what Razorpay reports now
  const again = await h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.alreadyProcessed, true);
  assert.equal(refundsAt(p.id).length, 1);
});

test("a payment left half-applied by a crash is finished when it is reported again", async () => {
  const { b, o } = await checkout();
  const p = h.razorpay().__registerPayment({ id: `pay_rv${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  // the crash: the payment row says paid, nothing else happened
  await Payment().updateOne({ orderId: o.id }, { $set: { status: "paid", paymentId: p.id, paidAt: new Date(Date.now() - 5 * MIN) } });
  assert.equal((await webhook(p)).status, 200);
  const bk = await get(b._id);
  assert.equal(bk.paymentStatus, "paid");
  assert.equal(bk.status, "confirmed");
});

test("a paid booking queued for review keeps the nights it still holds", async () => {
  const { L, b, o, from } = await checkout();
  // its hold on the second night expired and another guest took that night
  await BookingNight().updateMany({ bookingId: b._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const other = await h.api("POST", "/booking/", { token: h.userToken(await h.makeUser()), body: h.bookingBody(L, { checkIn: h.day(from + 1), checkOut: h.day(from + 2) }) });
  assert.equal(other.status, 201);
  await BookingNight().updateMany({ bookingId: b._id }, { $set: { expiresAt: new Date(Date.now() + 10 * MIN) } });
  await Booking().updateOne({ _id: b._id }, { $set: { holdExpiresAt: new Date(Date.now() + 10 * MIN) } });
  await pay(o);
  const bk = await get(b._id);
  assert.equal(bk.needsAttention, "inventory_conflict");
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id, date: new Date(`${h.day(from)}T00:00:00.000Z`) }), 1, "the night it held is still its own");
});

test("a booking with money taken or an open checkout cannot be deleted", async () => {
  const { b } = await checkout(); // open order
  const r = await h.api("DELETE", `/booking/${b._id}`, { token: AT });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "PAYMENT_ON_BOOKING");
});

// ---------------------------------------------------------------------------
// Cancellation rules
// ---------------------------------------------------------------------------
test("'decline' on a stay already confirmed is a host cancellation (cancelled, full refund), not a rejection", async () => {
  const { b, rp } = await paid({ manual: false });
  const r = await h.api("PATCH", "/booking/host/cancel", { token: HT, body: { bookingId: b._id } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.closedReason, "host_cancelled");
  assert.equal(refundsAt(rp.id).length, 1);
});

test("the guest route cannot close a host's own calendar block", async () => {
  const L = await h.makeListing(HOST);
  const blk = (await h.api("POST", "/booking/", { token: HT, body: { action: "host", propertyId: String(L._id), checkIn: `${h.day(900)}T00:00:00.000Z`, checkOut: `${h.day(901)}T00:00:00.000Z`, adults: 1, children: 0, infants: 0 } })).body.data;
  const r = await h.api("PATCH", "/booking/user/terminate", { token: HT, body: { bookingId: blk._id } });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "NOT_A_STAY");
});

test("from the check-in day only an admin can cancel a stay (its host payout is due)", async () => {
  const { b, rp } = await paid({ manual: false, startsIn: 0, nights: 2 });
  const r = await h.api("PATCH", "/booking/host/terminate", { token: HT, body: { bookingId: b._id } });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "STAY_STARTED");
  assert.equal((await get(b._id)).status, "confirmed");
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  assert.equal(refundsAt(rp.id).length, 1);
});

test("dismissing a flagged request whose deadline passed during the review gives the host a fresh deadline", async () => {
  const { b } = await paid({ manual: true });
  await Booking().updateOne({ _id: b._id }, { $set: { needsAttention: "inventory_conflict", requestExpiresAt: new Date(Date.now() - 60 * MIN) } });
  const r = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution: "dismiss" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const bk = await get(b._id);
  assert.ok(new Date(bk.requestExpiresAt) > new Date(Date.now() + 23 * 60 * MIN));
  await maintenance().run({ now: new Date() });
  assert.equal((await get(b._id)).status, "pending", "not expired the next tick");
});

test("the 'booked' mails are never sent for a booking closed before they went out", async () => {
  const { b, o } = await checkout({ manual: false });
  await pay(o);
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  h.resetEmails();
  const r = await h.api("POST", "/booking/updateStatus", { token: GT, body: { bookingId: b._id } });
  assert.equal(r.status, 409);
  const { logicalTemplate } = require("../../services/bookingNotifications");
  assert.ok(!h.sentEmails().some((m) => [34, 35, 36].includes(logicalTemplate(m.templateId))));
});

// ---------------------------------------------------------------------------
// Calendar and admin moves
// ---------------------------------------------------------------------------
const plus = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const blockOf = (L, d, e) => h.api("POST", "/booking/", { token: HT, body: { action: "host", propertyId: String(L._id), checkIn: `${d}T00:00:00.000Z`, checkOut: `${plus(e, 1)}T00:00:00.000Z`, adults: 1, children: 0, infants: 0 } });
const open = (L, d) => h.api("POST", `/booking/unblock-dates/${L._id}`, { token: HT, body: { selectedDate: d } });
const ledger = async (L) => (await BookingNight().find({ propertyId: L._id }).lean()).map((r) => r.date.toISOString().slice(0, 10)).sort();

test("two nights of one block opened at the same moment both open, the rest stays blocked", async () => {
  for (let i = 0; i < 3; i++) {
    const L = await h.makeListing(HOST);
    const D = h.day(950 + i * 10);
    assert.equal((await blockOf(L, D, plus(D, 4))).status, 201);
    const [a, c] = await Promise.all([open(L, plus(D, 1)), open(L, plus(D, 3))]);
    assert.deepEqual([a.status, c.status], [200, 200], JSON.stringify([a.body, c.body]));
    assert.deepEqual(await ledger(L), [D, plus(D, 2), plus(D, 4)]);
    const picker = (await h.api("GET", `/booking/check-dates/${L._id}`)).body.data.sort();
    assert.deepEqual(picker, [D, plus(D, 2), plus(D, 4)], "the guest picker agrees");
    await everyBlockOwnsItsNights(L);
  }
});

const span = (a, b) => {
  const out = [];
  for (let t = Date.parse(new Date(a).toISOString().slice(0, 10)); t < Date.parse(new Date(b).toISOString().slice(0, 10)); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};
// no block left claiming nights it does not hold in the ledger (or the reverse)
async function everyBlockOwnsItsNights(L) {
  for (const blk of await Booking().find({ propertyId: L._id, action: "host", status: { $nin: ["cancelled", "rejected"] } }).lean()) {
    const own = (await BookingNight().find({ bookingId: blk._id }).lean()).map((r) => r.date.toISOString().slice(0, 10)).sort();
    assert.deepEqual(own, span(blk.checkIn, blk.checkOut), `block ${blk._id} owns exactly the nights it spans`);
  }
}

test("a block split that loses a race with another tap leaves no half-made block behind", async () => {
  const L = await h.makeListing(HOST);
  const D = h.day(1100);
  assert.equal((await blockOf(L, D, plus(D, 4))).status, 201);
  // the other tap's split lands between this one's read and its own split
  const B = Booking();
  const original = B.updateOne;
  let staged = false;
  B.updateOne = function (filter, update, ...rest) {
    if (!staged && update && update.$set && update.$set.nights !== undefined && filter && filter.checkOut) {
      staged = true;
      return (async () => {
        const other = await open(L, plus(D, 3));
        assert.equal(other.status, 200, JSON.stringify(other.body));
        return original.call(B, filter, update, ...rest);
      })();
    }
    return original.call(this, filter, update, ...rest);
  };
  let r;
  try {
    r = await open(L, plus(D, 1));
  } finally {
    B.updateOne = original;
  }
  assert.ok(staged, "the race was staged");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await ledger(L), [D, plus(D, 2), plus(D, 4)]);
  await everyBlockOwnsItsNights(L);
});

// The same two taps as above, in the interleavings that used to leave a block stretched back over nights it had
// given away (the guest picker then showed an open night as blocked) or split off a block that holds no nights.
// Block of five nights D..D+4, nights D+1 and D+3 opened: only D, D+2 and D+4 stay blocked, in every view.
async function onlyOneAndThreeOpen(L, D) {
  assert.deepEqual(await ledger(L), [D, plus(D, 2), plus(D, 4)]);
  assert.deepEqual((await h.api("GET", `/booking/check-dates/${L._id}`)).body.data.sort(), [D, plus(D, 2), plus(D, 4)], "the guest picker agrees");
  await everyBlockOwnsItsNights(L);
}
const dayKey = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : null);

test("a tap that found its block just before another tap split it opens its night on the block that holds it now", async () => {
  const L = await h.makeListing(HOST);
  const D = h.day(1200);
  assert.equal((await blockOf(L, D, plus(D, 4))).status, 201);
  // this tap has read who owns its night (the whole block) when the other tap's whole split lands
  const BN = BookingNight();
  const original = BN.findOne;
  let staged = false;
  BN.findOne = function (filter, ...rest) {
    const query = original.call(this, filter, ...rest);
    if (staged || !filter || dayKey(filter.date) !== plus(D, 3)) return query;
    staged = true;
    const exec = query.exec;
    query.exec = async function (...args) {
      const row = await exec.apply(this, args);
      const other = await open(L, plus(D, 1));
      assert.equal(other.status, 200, JSON.stringify(other.body));
      return row;
    };
    return query;
  };
  let r;
  try {
    r = await open(L, plus(D, 3));
  } finally {
    BN.findOne = original;
  }
  assert.ok(staged, "the race was staged");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await onlyOneAndThreeOpen(L, D);
});

test("a tap whose last write comes late does not stretch its block back over the nights another tap split off", async () => {
  const L = await h.makeListing(HOST);
  const D = h.day(1300);
  assert.equal((await blockOf(L, D, plus(D, 4))).status, 201);
  // this tap has split the block and is about to release its night when the other tap's whole split lands
  const inventory = require("../../services/inventory");
  const original = inventory.releaseNights;
  let staged = false;
  inventory.releaseNights = async function (...args) {
    if (!staged) {
      staged = true;
      const other = await open(L, plus(D, 1));
      assert.equal(other.status, 200, JSON.stringify(other.body));
    }
    return original.apply(this, args);
  };
  let r;
  try {
    r = await open(L, plus(D, 3));
  } finally {
    inventory.releaseNights = original;
  }
  assert.ok(staged, "the race was staged");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await onlyOneAndThreeOpen(L, D);
});

test("a late last write cannot make the other tap split off a block that holds no nights", async () => {
  const L = await h.makeListing(HOST);
  const D = h.day(1400);
  assert.equal((await blockOf(L, D, plus(D, 4))).status, 201);
  // The order: tap A (night 3) splits and stops before it releases its night; tap B (night 1) does its whole split,
  // release and end write and stops before its last look at the calendar; A finishes; B takes its last look.
  const gate = () => {
    let go;
    const wait = new Promise((resolve, reject) => {
      go = resolve;
      setTimeout(() => reject(new Error("the staged order did not happen")), 20_000).unref();
    });
    wait.catch(() => {});
    return { wait, go };
  };
  const aAtRelease = gate();
  const bAtLastLook = gate();
  const aDone = gate();
  const inventory = require("../../services/inventory");
  const BN = BookingNight();
  const release = inventory.releaseNights;
  const findOne = BN.findOne;
  let released = false;
  let looks = 0;
  inventory.releaseNights = async function (...args) {
    if (!released) {
      released = true;
      aAtRelease.go();
      await bAtLastLook.wait;
    }
    return release.apply(this, args);
  };
  BN.findOne = function (filter, ...rest) {
    const query = findOne.call(this, filter, ...rest);
    if (!filter || dayKey(filter.date) !== plus(D, 1) || ++looks !== 2) return query;
    const exec = query.exec;
    query.exec = async function (...args) {
      bAtLastLook.go();
      await aDone.wait;
      return exec.apply(this, args);
    };
    return query;
  };
  let a, b;
  try {
    const tapA = open(L, plus(D, 3));
    await aAtRelease.wait;
    const tapB = open(L, plus(D, 1));
    a = await tapA;
    aDone.go();
    b = await tapB;
  } finally {
    inventory.releaseNights = release;
    BN.findOne = findOne;
  }
  assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
  await onlyOneAndThreeOpen(L, D);
});

test("a date with another time zone offset is refused rather than read as the wrong night", async () => {
  const L = await h.makeListing(HOST);
  assert.equal((await h.api("POST", `/booking/unblock-dates/${L._id}`, { token: HT, body: { selectedDate: "2027-01-10T00:00:00+05:30" } })).status, 400);
});

test("an admin move that loses a race with a cancel changes nothing and leaves no nights behind", async () => {
  const { b, from } = await paid();
  const inventory = require("../../services/inventory");
  const original = inventory.reserveNights;
  inventory.reserveNights = async (args) => {
    const r = await original(args);
    await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled" } }); // cancelled at this very moment
    return r;
  };
  let r;
  try {
    const [y, m, d] = h.day(from + 30).split("-").map(Number);
    const [y2, m2, d2] = h.day(from + 32).split("-").map(Number);
    r = await h.api("POST", `/booking/admin-modify?bookingId=${b._id}&from=${m}/${d}/${y}&to=${m2}/${d2}/${y2}&guest=2&adults=2`, { token: AT });
  } finally {
    inventory.reserveNights = original;
  }
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "BOOKING_CHANGED");
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id, date: new Date(`${h.day(from + 30)}T00:00:00.000Z`) }), 0, "the new nights went back");
});

test("an admin move stores the head count as adults plus children", async () => {
  const { b, from } = await paid();
  const [y, m, d] = h.day(from).split("-").map(Number);
  const [y2, m2, d2] = h.day(from + 2).split("-").map(Number);
  const r = await h.api("POST", `/booking/admin-modify?bookingId=${b._id}&from=${m}/${d}/${y}&to=${m2}/${d2}/${y2}&guest=9&adults=2&children=1`, { token: AT });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await get(b._id)).guests, 3);
});

// ---------------------------------------------------------------------------
// Mail wording and safety
// ---------------------------------------------------------------------------
test("refund wording follows the real status for hosts too; an empty allowlist blocks all mail", async () => {
  const { refundText } = refunds();
  assert.match(refundText({ status: "processed", amountPaise: 100000 }, "host"), /has been refunded ₹1,000/);
  assert.match(refundText({ status: "owed", amountPaise: 100000 }, "host"), /is being refunded ₹1,000/);
  assert.match(refundText(null, "guest", { unclear: true }), /Our team is checking/);
  const { isUndeliverable } = require("../../utils/sendEmail");
  const before = process.env.EMAIL_ALLOWLIST;
  try {
    process.env.EMAIL_ALLOWLIST = " , ";
    assert.equal(isUndeliverable("anyone@gmail.com"), true, "set but empty: nobody");
  } finally {
    if (before === undefined) delete process.env.EMAIL_ALLOWLIST;
    else process.env.EMAIL_ALLOWLIST = before;
  }
});

// ---------------------------------------------------------------------------
// Gaps found by the mutation check (a rule broken on purpose that no test caught)
// ---------------------------------------------------------------------------
test("refund attempts at the same moment call Razorpay once even when it answers slowly", async () => {
  const { b, rp } = await paid();
  await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled" } });
  const pay = await Payment().findOne({ paymentId: rp.id });
  await refunds().owe(pay._id, { reason: "admin_cancelled" });
  const real = h.razorpay().payments.refund;
  let calls = 0;
  h.razorpay().payments.refund = async (...args) => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 150));
    return real(...args);
  };
  try {
    await Promise.all([refunds().settle(pay._id), refunds().settle(pay._id), refunds().sweep({ now: new Date(Date.now() + MIN) })]);
  } finally {
    h.razorpay().payments.refund = real;
  }
  assert.equal(calls, 1);
  assert.equal(refundsAt(rp.id).length, 1);
});

test("a part already refunded by hand (Razorpay dashboard) is topped up to exactly the amount paid", async () => {
  const { b, rp } = await paid();
  await Booking().updateOne({ _id: b._id }, { $set: { status: "cancelled" } });
  const pay = await Payment().findOne({ paymentId: rp.id });
  await refunds().owe(pay._id, { reason: "admin_cancelled" });
  await h.razorpay().payments.refund(rp.id, { amount: 10_000, speed: "normal" }); // ₹100 by hand
  assert.equal((await refunds().settle(pay._id)).status, "processed");
  assert.equal(refundsAt(rp.id).reduce((sum, r) => sum + r.amount, 0), pay.amount, "the guest gets back exactly what they paid");
});

test("a payment applied at the moment an admin cancels the booking never brings it back", async () => {
  const { b, o } = await checkout();
  const B = Booking();
  const original = B.findOneAndUpdate;
  let staged = false;
  B.findOneAndUpdate = function (filter, update, ...rest) {
    if (!staged && update && update.$set && update.$set.paymentStatus === "paid" && filter && String(filter._id) === String(b._id)) {
      staged = true;
      return (async () => {
        await B.updateOne({ _id: b._id }, { $set: { status: "cancelled", closedReason: "admin_cancelled", closedAt: new Date() } });
        await require("../../services/inventory").releaseNights(b._id);
        return original.call(B, filter, update, ...rest);
      })();
    }
    return original.call(this, filter, update, ...rest);
  };
  let p, v;
  try {
    ({ p, v } = await pay(o));
  } finally {
    B.findOneAndUpdate = original;
  }
  assert.ok(staged, "the race was staged");
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.lateCapture, true);
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.notEqual(bk.paymentStatus, "paid");
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id }), 0, "its nights stay free");
  assert.equal(refundsAt(p.id).length, 1, "refunded in full, once");
});

test("a host cannot accept a request after its deadline, even before the clock has closed it", async () => {
  const { b, rp } = await paid({ manual: true });
  await Booking().updateOne({ _id: b._id }, { $set: { requestExpiresAt: new Date(Date.now() - MIN) } });
  const r = await h.api("PATCH", "/booking/host/confirm", { token: HT, body: { bookingId: b._id } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  const bk = await get(b._id);
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.closedReason, "request_expired");
  assert.equal(refundsAt(rp.id).length, 1);
});

test("a paid request under review never expires: the review decides", async () => {
  const { b, rp } = await paid({ manual: true });
  await Booking().updateOne({ _id: b._id }, { $set: { needsAttention: "inventory_conflict", requestExpiresAt: new Date(Date.now() - 60 * MIN) } });
  await maintenance().run({ now: new Date() });
  const bk = await get(b._id);
  assert.equal(bk.status, "pending");
  assert.equal(bk.needsAttention, "inventory_conflict");
  assert.equal(refundsAt(rp.id).length, 0);
});

test("a request stays open until its deadline to the millisecond, and closes at it", async () => {
  const { b, rp } = await paid({ manual: true });
  const deadline = new Date(Date.now() + 30 * MIN);
  await Booking().updateOne({ _id: b._id }, { $set: { requestExpiresAt: deadline } });
  await maintenance().run({ now: new Date(deadline.getTime() - 1) });
  assert.equal((await get(b._id)).status, "pending");
  assert.equal(refundsAt(rp.id).length, 0);
  await maintenance().run({ now: deadline });
  assert.equal((await get(b._id)).closedReason, "request_expired");
});

test("the 'booked' mails are not sent for a booking cancelled after it was read for sending", async () => {
  const { b } = await paid({ manual: false });
  const notify = require("../../services/bookingNotifications");
  const stale = await Booking().findById(b._id).populate("userId hostId propertyId payment");
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  h.resetEmails();
  assert.equal((await notify.deliverPaid(stale)).skipped, true);
  assert.ok(!h.sentEmails().some((m) => [34, 35, 36].includes(notify.logicalTemplate(m.templateId))));
});

test("keeping a flagged booking takes back only the night it lost; the night it holds is never given up", async () => {
  const { L, b, o, from } = await checkout();
  // its hold on the second night lapsed and another guest's hold took that night
  await BookingNight().updateMany({ bookingId: b._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const other = (await h.api("POST", "/booking/", { token: h.userToken(await h.makeUser()), body: h.bookingBody(L, { checkIn: h.day(from + 1), checkOut: h.day(from + 2) }) })).body.data;
  await BookingNight().updateMany({ bookingId: b._id }, { $set: { expiresAt: new Date(Date.now() + 10 * MIN) } });
  await Booking().updateOne({ _id: b._id }, { $set: { holdExpiresAt: new Date(Date.now() + 10 * MIN) } });
  await pay(o);
  assert.equal((await get(b._id)).needsAttention, "inventory_conflict");
  // the other guest never paid: their hold lapses
  await BookingNight().updateMany({ bookingId: other._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const r = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution: "keep" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const bk = await get(b._id);
  assert.equal(bk.status, "confirmed");
  assert.equal(bk.needsAttention, null);
  assert.deepEqual((await BookingNight().find({ bookingId: b._id }).lean()).map((n) => n.date.toISOString().slice(0, 10)).sort(), [h.day(from), h.day(from + 1)]);
});
