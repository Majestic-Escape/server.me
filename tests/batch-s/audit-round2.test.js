// Fixes from the second adversarial audit (2026-11-30, seven reviewers): each
// test pins one finding that was verified in the code before it was fixed.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const BookingNight = () => require("../../models/BookingNight");
const Payment = () => require("../../models/Payment");
const refunds = () => require("../../services/refunds");
const maintenance = () => require("../../services/bookingMaintenance");
const notify = () => require("../../services/bookingNotifications");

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
const DAY = 24 * 60 * MIN;
const rzp = () => h.razorpay().__mock;
let start = 1200;
let seq = 0;
async function checkout({ token = GT, listing, manual = false, policy = { flexible: true }, startsIn, nights = 2 } = {}) {
  const L = listing || (await h.makeListing(HOST, { bookingType: { manual }, cancellationType: policy }));
  const from = startsIn !== undefined ? startsIn : (start += 4);
  const created = await h.api("POST", "/booking/", { token, body: h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + nights) }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const b = created.body.data;
  const o = (await h.api("POST", "/payment/create-order", { token, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  return { L, b, o, from };
}
async function pay(o, token = GT) {
  const p = h.razorpay().__registerPayment({ id: `pay_ar${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  const v = await h.api("POST", "/payment/verify-payment", { token, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
  return { p, v };
}
async function paid(opts = {}) {
  const c = await checkout(opts);
  const { p, v } = await pay(c.o, opts.token || GT);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return { ...c, rp: p };
}
const refundsAt = (rpId) => [...rzp().refunds.values()].filter((r) => r.payment_id === rpId && r.status !== "failed");
const get = (id) => Booking().findById(id).lean();
const mdy = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${m}/${d}/${y}`;
};
async function interruptedAdminCancel(bookingId) {
  const original = refunds().owe;
  refunds().owe = async () => {
    throw new Error("simulated crash after the close");
  };
  try {
    return await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId } });
  } finally {
    refunds().owe = original;
  }
}

// ---------------------------------------------------------------------------
// Who can cancel what
// ---------------------------------------------------------------------------
test("a guest can't cancel a stay from its check-in day; an admin can", async () => {
  const { b, rp } = await paid({ startsIn: 0 });
  const r = await h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: b._id } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, "STAY_STARTED");
  assert.equal((await get(b._id)).status, "confirmed");
  assert.ok((await BookingNight().countDocuments({ bookingId: b._id })) > 0, "tonight stays booked");
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  assert.equal(refundsAt(rp.id).length, 1);
});

test("a host who booked their own listing gets the guest's refund rules on the host routes too", async () => {
  for (const route of ["/booking/host/terminate", "/booking/host/cancel"]) {
    const L = await h.makeListing(HOST, { bookingType: { manual: false }, cancellationType: { strict: true } });
    const { b, rp } = await paid({ token: HT, listing: L });
    const r = await h.api("PATCH", route, { token: HT, body: { bookingId: b._id } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await get(b._id)).closedReason, "guest_cancelled", route);
    assert.equal(refundsAt(rp.id).length, 0, `${route}: strict policy, no refund`);
  }
});

test("a request that expired is reported to the host as 'gets a full refund', never as already refunded", async () => {
  const { b } = await paid({ manual: true });
  await Booking().updateOne({ _id: b._id }, { $set: { requestExpiresAt: new Date(Date.now() - MIN) } });
  rzp().fail.paymentsRefund = true;
  let r;
  try {
    r = await h.api("PATCH", "/booking/host/confirm", { token: HT, body: { bookingId: b._id } });
  } finally {
    rzp().fail.paymentsRefund = false;
  }
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "REQUEST_EXPIRED");
  assert.doesNotMatch(r.body.message, /has been refunded/);
});

// ---------------------------------------------------------------------------
// Closing steps that stopped half-way
// ---------------------------------------------------------------------------
test("a booking under review whose cancel was interrupted is still refunded by maintenance", async () => {
  const { b, o } = await checkout();
  await Booking().updateOne({ _id: b._id }, { $set: { "quote.totalPaise": o.amount + 100 } }); // captured amount won't match: queued for review
  const { p } = await pay(o);
  const flagged = await get(b._id);
  assert.equal(flagged.needsAttention, "amount_mismatch");
  assert.notEqual(flagged.paymentStatus, "paid");
  const r = await interruptedAdminCancel(b._id);
  assert.equal(r.status, 200, "the cancel stands; the refund is finished later");
  assert.equal((await get(b._id)).status, "cancelled");
  assert.equal(refundsAt(p.id).length, 0);
  await maintenance().run({ now: new Date(Date.now() + 10 * MIN) });
  assert.equal(refundsAt(p.id).length, 1, "refunded by maintenance");
});

test("a cancel interrupted more than a week ago is still finished", async () => {
  const { b, rp } = await paid();
  await interruptedAdminCancel(b._id);
  await maintenance().run({ now: new Date(Date.now() + 9 * DAY) });
  assert.equal(refundsAt(rp.id).length, 1);
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id }), 0);
});

test("an interrupted cancel answers 'the team is checking the refund' instead of an error", async () => {
  const { b } = await paid();
  const r = await interruptedAdminCancel(b._id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refundUnclear, true);
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id }), 0, "nights freed at once");
});

test("a calendar-sync failure doesn't stop booking maintenance on the same clock tick", async () => {
  const { b } = await paid({ manual: true });
  await Booking().updateOne({ _id: b._id }, { $set: { requestExpiresAt: new Date(Date.now() - MIN) } });
  const calendarSync = require("../../services/calendarSync");
  const original = calendarSync.runDue;
  calendarSync.runDue = async () => {
    throw new Error("simulated sync failure");
  };
  let r;
  try {
    r = await h.api("GET", "/calendarSync/cron/sweep", { token: "test-cron-secret" });
  } finally {
    calendarSync.runDue = original;
  }
  assert.equal(r.status, 500, "the clock still sees the sync failure");
  assert.equal((await get(b._id)).closedReason, "request_expired", "maintenance ran anyway");
});

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------
test("a guest told their refund is on its way hears once more when it completes", async () => {
  const { b, rp } = await paid();
  rzp().refundStatus = "pending";
  let r;
  try {
    r = await h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: b._id } });
  } finally {
    rzp().refundStatus = "processed";
  }
  assert.equal(r.body.refund.status, "pending", JSON.stringify(r.body));
  const row = await Payment().findOne({ paymentId: rp.id }).lean();
  assert.equal(row.refundDue.guestToldStatus, "pending");
  rzp().refunds.get(row.refundId).status = "processed";
  h.resetEmails();
  const mine = () => h.sentEmails().filter((m) => m.recipientEmail === G.email && JSON.stringify(m).includes(String(b._id)));
  await refunds().sweep({ now: new Date(Date.now() + 60 * MIN) });
  assert.equal(mine().length, 1, JSON.stringify(h.sentEmails()));
  assert.match(JSON.stringify(mine()[0]), /has been sent|has been refunded/);
  await refunds().sweep({ now: new Date(Date.now() + 120 * MIN) });
  assert.equal(mine().length, 1, "told once");
});

test("'Refunded another way' marks the booking and payment refunded and is audited; a retry is audited too", async () => {
  const AdminAuditLog = require("../../models/AdminAuditLog");
  const { b, rp } = await paid();
  rzp().fail.paymentsRefund = true;
  try {
    assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
    const retry = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution: "refund_retry" } });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.refunds[0].status, "owed", "Razorpay still refusing");
  } finally {
    rzp().fail.paymentsRefund = false;
  }
  const row = await Payment().findOne({ paymentId: rp.id }).lean();
  assert.equal(await AdminAuditLog.countDocuments({ action: "refund.retried", targetId: row._id }), 1);
  assert.equal((await get(b._id)).paymentStatus, "paid", "still owed");
  const r = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution: "refund_settled", note: "bank transfer UTR 123" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refunds[0].status, "dismissed");
  assert.equal((await get(b._id)).paymentStatus, "refunded");
  assert.equal((await Payment().findById(row._id).lean()).status, "refunded");
  assert.equal(await AdminAuditLog.countDocuments({ action: "refund.settled_manually", targetId: row._id }), 1);
  assert.equal(refundsAt(rp.id).length, 0, "no Razorpay refund on top");
  // again: nothing owed any more
  const again = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution: "refund_settled", note: "again" } });
  assert.equal(again.status, 409);
  assert.equal(await AdminAuditLog.countDocuments({ action: "refund.settled_manually", targetId: row._id }), 1, "nothing audited for a no-op");
});

test("'Refunded another way' that lost a race (the refund went out meanwhile) is not audited as settled", async () => {
  const AdminAuditLog = require("../../models/AdminAuditLog");
  const { b, rp } = await paid();
  rzp().fail.paymentsRefund = true;
  try {
    assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  } finally {
    rzp().fail.paymentsRefund = false;
  }
  const row = await Payment().findOne({ paymentId: rp.id }).lean();
  // the sweep sends it at the very moment the admin presses the button
  const original = refunds().dismiss;
  refunds().dismiss = async (id, opts) => {
    await refunds().settle(id);
    return original(id, opts);
  };
  let r;
  try {
    r = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution: "refund_settled", note: "bank transfer" } });
  } finally {
    refunds().dismiss = original;
  }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refunds[0].status, "processed", "it was refunded, not settled another way");
  assert.equal(await AdminAuditLog.countDocuments({ action: "refund.settled_manually", targetId: row._id }), 0);
});

test("a refund already sent (bank still confirming) can't be retried or settled; the admin is told why", async () => {
  const { b, rp } = await paid();
  rzp().refundStatus = "pending";
  try {
    assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  } finally {
    rzp().refundStatus = "processed";
  }
  for (const resolution of ["refund_retry", "refund_settled"]) {
    const r = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution, note: "x" } });
    assert.equal(r.status, 409, resolution);
    assert.match(r.body.message, /already sent/i);
  }
  assert.equal(refundsAt(rp.id).length, 1);
});

// ---------------------------------------------------------------------------
// Mails
// ---------------------------------------------------------------------------
test("an admin change of only the head count is told to the guest, as a guest change (not new dates)", async () => {
  const { b, from } = await paid();
  const url = (adults) => `/booking/admin-modify?bookingId=${b._id}&from=${mdy(h.day(from + 20))}&to=${mdy(h.day(from + 22))}&guest=${adults}&adults=${adults}`;
  assert.equal((await h.api("POST", url(2), { token: AT })).status, 200);
  h.resetEmails();
  const r = await h.api("POST", url(3), { token: AT });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const toGuest = h.sentEmails().filter((m) => m.recipientEmail === G.email);
  assert.equal(toGuest.length, 1, JSON.stringify(h.sentEmails()));
  assert.doesNotMatch(JSON.stringify(toGuest[0]), /new dates/i);
  assert.match(JSON.stringify(toGuest[0]), /3 adults/);
});

test("a listing without check-in/check-out hours never shows them as 12 a.m.", () => {
  const { changeTime } = require("../../utils/changeTime");
  assert.equal(changeTime(""), "");
  assert.equal(changeTime(null), "");
  assert.equal(changeTime(undefined), "");
  assert.equal(changeTime("0"), "12 a.m.");
  assert.equal(changeTime("14"), "2 p.m.");
});

test("the paid-booking mails carry the payment id even when the booking isn't linked to its payment", async () => {
  const { b, rp } = await paid();
  await Booking().updateOne({ _id: b._id }, { $unset: { payment: 1 }, $set: { "notifications.paidAt": null, "notifications.sent": [] } });
  h.resetEmails();
  const bk = await Booking().findById(b._id).populate("userId hostId propertyId payment");
  assert.equal((await notify().deliverPaid(bk)).sent, true);
  const templated = h.sentEmails().filter((m) => m.templateId && m.params && "paymentId" in m.params);
  assert.ok(templated.length > 0, JSON.stringify(h.sentEmails()));
  assert.ok(templated.every((m) => m.params.paymentId === rp.id), JSON.stringify(templated.map((m) => [m.templateId, m.params.paymentId])));
});

test("confirmation mails are not sent for a booking cancelled after it was read for sending", async () => {
  for (const manual of [false, true]) {
    const { b } = await paid({ manual });
    if (manual) assert.equal((await h.api("PATCH", "/booking/host/confirm", { token: HT, body: { bookingId: b._id } })).status, 200);
    await Booking().updateOne({ _id: b._id }, { $set: { "notifications.confirmedAt": null, "notifications.sent": [] } });
    const stale = await Booking().findById(b._id).populate("userId hostId propertyId payment");
    assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
    h.resetEmails();
    const r = manual ? await notify().deliverHostConfirmed(stale, stale.payment) : await notify().deliverInstantConfirmed(stale);
    assert.equal(r.skipped, true, JSON.stringify(r));
    assert.equal(h.sentEmails().length, 0, JSON.stringify(h.sentEmails()));
  }
});

test("cancellation mails that failed (mail provider down) are sent later by maintenance, once each", async () => {
  const axios = require("axios");
  const originalPost = axios.post;
  const before = process.env.EMAIL_DISABLED;
  const wire = [];
  let down = true;
  axios.post = async (url, payload) => {
    if (down) {
      const e = new Error("Request failed with status code 503");
      e.response = { status: 503, data: { message: "Service unavailable" } };
      throw e;
    }
    wire.push(payload);
    return { data: { messageId: `<m${wire.length}@brevo>` } };
  };
  process.env.EMAIL_DISABLED = "0";
  try {
    const { b } = await paid();
    const r = await h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: b._id } });
    assert.equal(r.status, 200, "the cancel itself never fails on mail");
    assert.equal(wire.length, 0);
    down = false;
    // (other tests' bookings may have their own mails due on these runs)
    const about = () => wire.filter((p) => JSON.stringify(p).includes(String(b._id)));
    await maintenance().run({ now: new Date(Date.now() + 20 * MIN) });
    const toGuest = about().filter((p) => p.to[0].email === G.email);
    const toHost = about().filter((p) => p.to[0].email === HOST.email);
    assert.ok(toGuest.length >= 1 && toHost.length >= 1, JSON.stringify(wire.map((p) => [p.to[0].email, p.templateId])));
    const count = about().length;
    await maintenance().run({ now: new Date(Date.now() + 40 * MIN) });
    assert.equal(about().length, count, "nobody mailed twice");
    assert.ok((await get(b._id)).notifications.closedAt, "marked done");
  } finally {
    axios.post = originalPost;
    if (before === undefined) delete process.env.EMAIL_DISABLED;
    else process.env.EMAIL_DISABLED = before;
  }
});

// ---------------------------------------------------------------------------
// Nights
// ---------------------------------------------------------------------------
test("a failed 'keep' never turns the booking's held nights into permanent blocks", async () => {
  const { L, b, o, from } = await checkout();
  await Booking().updateOne({ _id: b._id }, { $set: { "quote.totalPaise": o.amount + 100 } }); // review: amount mismatch
  await pay(o);
  assert.equal((await get(b._id)).needsAttention, "amount_mismatch");
  // its holds lapse and another guest's checkout takes the second night
  await BookingNight().updateMany({ bookingId: b._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const other = await h.api("POST", "/booking/", { token: h.userToken(await h.makeUser()), body: h.bookingBody(L, { checkIn: h.day(from + 1), checkOut: h.day(from + 2) }) });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const r = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution: "keep" } });
  assert.notEqual(r.status, 200, JSON.stringify(r.body));
  const rows = await BookingNight().find({ bookingId: b._id }).lean();
  assert.ok(rows.every((n) => n.expiresAt !== null), `only holds, never permanent: ${JSON.stringify(rows)}`);
});

test("a hold that lost a night between the check and the extension is reported lost", async () => {
  const inventory = require("../../services/inventory");
  const { b, from } = await checkout();
  const nights = inventory.nightsBetween(`${h.day(from)}T00:00:00.000Z`, `${h.day(from + 2)}T00:00:00.000Z`);
  const BN = BookingNight();
  const original = BN.updateMany;
  BN.updateMany = function (filter, update, ...rest) {
    BN.updateMany = original;
    // another checkout reclaims one of its (lapsed) nights at this very moment
    return BN.deleteOne({ bookingId: b._id, date: nights[1] }).then(() => original.call(BN, filter, update, ...rest));
  };
  let ok;
  try {
    ok = await inventory.extendHold({ bookingId: b._id, nights });
  } finally {
    BN.updateMany = original;
  }
  assert.equal(ok, false);
});

test("an admin move whose old nights couldn't be released still reports and mails the move; re-submitting cleans up", async () => {
  const inventory = require("../../services/inventory");
  const { b, from } = await paid();
  const url = `/booking/admin-modify?bookingId=${b._id}&from=${mdy(h.day(from + 30))}&to=${mdy(h.day(from + 32))}&guest=2&adults=2`;
  const original = inventory.releaseNights;
  let failures = 2;
  inventory.releaseNights = async (...args) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("simulated write failure");
    }
    return original(...args);
  };
  h.resetEmails();
  let r;
  try {
    r = await h.api("POST", url, { token: AT });
  } finally {
    inventory.releaseNights = original;
  }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(h.sentEmails().some((m) => m.recipientEmail === G.email), "the guest was told");
  const old = [h.day(from), h.day(from + 1)].map((d) => new Date(`${d}T00:00:00.000Z`));
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id, date: { $in: old } }), 2, "left over by the failure");
  assert.equal((await h.api("POST", url, { token: AT })).status, 200);
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id, date: { $in: old } }), 0, "cleaned up");
  assert.equal(await BookingNight().countDocuments({ bookingId: b._id }), 2, "the new nights stay");
});

test("public calendar endpoints never echo internal error text", async () => {
  const L = await h.makeListing(HOST);
  const B = Booking();
  const original = B.find;
  B.find = () => {
    throw new Error("internal detail mongodb://secret-host");
  };
  try {
    for (const path of [`/booking/check-dates/${L._id}`, `/booking/blocked-dates/${L._id}`]) {
      const r = await h.api("GET", path, { token: HT });
      assert.equal(r.status, 500, path);
      assert.doesNotMatch(JSON.stringify(r.body), /internal detail|mongodb/, path);
    }
  } finally {
    B.find = original;
  }
});
