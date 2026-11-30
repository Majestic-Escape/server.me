// What guests and mails are told (owner rules 2026-11-30): the v2 Brevo
// templates are the ones sent, times read right, staging can only mail
// allow-listed people, the guest sees the real refund status and the server's
// cancellation deadline, and a request an admin is reviewing never expires.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");

let G, GT, HOST, HT, AT;
test.before(async () => {
  await h.start();
  G = await h.makeUser({ firstName: "Priya", lastName: "Guestlast" });
  GT = h.userToken(G);
  HOST = await h.makeUser({ role: "host", firstName: "Rahul", lastName: "Hostlast", phoneNumber: "9123456780" });
  HT = h.userToken(HOST);
  AT = h.adminToken(await h.makeAdmin());
});
test.after(async () => h.stop());

let start = 700;
let seq = 0;
async function checkout({ manual = false, policy = { flexible: true }, startsIn } = {}) {
  const L = await h.makeListing(HOST, { bookingType: { manual }, cancellationType: policy, checkinTime: "14" });
  const from = startsIn !== undefined ? startsIn : (start += 4);
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + 2) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  return { L, b, o };
}
async function pay(o) {
  const p = h.razorpay().__registerPayment({ id: `pay_vw${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  return h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
}

test("the v2 templates are what is sent; the old ids are no longer used for these mails", async () => {
  const { TEMPLATE_V2 } = require("../../services/bookingNotifications");
  assert.equal(Object.keys(TEMPLATE_V2).length, 18);
  assert.equal(new Set(Object.values(TEMPLATE_V2)).size, 18, "every old template has its own v2");
  const { b, o } = await checkout();
  h.resetEmails();
  await pay(o);
  assert.equal((await h.api("POST", "/booking/updateStatus", { token: GT, body: { bookingId: b._id } })).status, 200);
  const sent = h.sentEmails();
  const guest = sent.find((m) => m.recipientEmail === G.email);
  const host = sent.find((m) => m.recipientEmail === HOST.email);
  assert.equal(guest.templateId, TEMPLATE_V2[35]);
  assert.equal(host.templateId, TEMPLATE_V2[34]);
  // the guest's confirmation carries the host's contact (voucher data) for the v2 "Your host" row
  assert.equal(guest.params.hostContact, "9123456780");
  assert.ok(guest.params.hostEmail);
  assert.ok(sent.every((m) => !Object.keys(TEMPLATE_V2).map(Number).includes(m.templateId)), "no old id left");
});

test("check-in and check-out hours read right in mails (noon is 12 p.m.)", async () => {
  const { changeTime } = require("../../utils/changeTime");
  assert.deepEqual(["0", "9", "11", "12", "14", "23", undefined, "14:30", "abc"].map(changeTime), ["12 a.m.", "9 a.m.", "11 a.m.", "12 p.m.", "2 p.m.", "11 p.m.", "", "", ""]);
});

test("EMAIL_ALLOWLIST (staging): only listed recipients can be mailed; unset = everyone", async () => {
  const { isUndeliverable } = require("../../utils/sendEmail");
  const before = process.env.EMAIL_ALLOWLIST;
  try {
    process.env.EMAIL_ALLOWLIST = "owner+qa@gmail.com, *@majestic-qa.example.in";
    assert.equal(isUndeliverable("owner+qa@gmail.com"), false);
    assert.equal(isUndeliverable("Owner+QA@Gmail.com"), false, "case-insensitive");
    assert.equal(isUndeliverable("someone@majestic-qa.example.in"), false);
    assert.equal(isUndeliverable("real.guest@gmail.com"), true, "a real person is never mailed from staging");
    assert.equal(isUndeliverable("x@evil-majestic-qa.example.in.com"), true);
    delete process.env.EMAIL_ALLOWLIST;
    assert.equal(isUndeliverable("real.guest@gmail.com"), false, "production: no allowlist");
    assert.equal(isUndeliverable("a@test.invalid"), true, "reserved domains still skipped");
  } finally {
    if (before === undefined) delete process.env.EMAIL_ALLOWLIST;
    else process.env.EMAIL_ALLOWLIST = before;
  }
});

test("the guest sees the server's free-cancellation deadline and the real refund status", async () => {
  const { b, o } = await checkout({ policy: { moderate: true } });
  await pay(o);
  let list = (await h.api("GET", "/booking/data", { token: GT })).body.data;
  let mine = list.find((x) => String(x._id) === String(b._id));
  const ci = new Date(`${h.day(start)}T08:30:00.000Z`); // 14:00 IST on the check-in day
  assert.equal(mine.refundableUntil, new Date(ci.getTime() - 7 * 24 * 3600_000).toISOString());
  assert.equal(mine.refund, null);
  const one = (await h.api("GET", `/booking/${b._id}`, { token: GT })).body.data;
  assert.equal(one.refundableUntil, mine.refundableUntil, "the single-booking view agrees");
  assert.equal((await h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: b._id, expectStatus: "confirmed" } })).status, 200);
  list = (await h.api("GET", "/booking/data", { token: GT })).body.data;
  mine = list.find((x) => String(x._id) === String(b._id));
  assert.equal(mine.refund.status, "processed");
  assert.equal(mine.refund.amount, o.amount / 100);
  assert.equal(mine.payment.refundDue.lastError, undefined, "no retry bookkeeping for the guest");
  // the host's view of the same booking carries no refund deadline (it is the guest's)
  const hostView = (await h.api("GET", `/booking/${b._id}`, { token: HT })).body.data;
  assert.equal(hostView.refundableUntil, undefined);
});

test("money that landed after the booking closed stays visible to the guest until it is back", async () => {
  const { b, o } = await checkout();
  assert.equal((await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: b._id } })).status, 200);
  h.razorpay().__mock.fail.paymentsRefund = true;
  try {
    const v = await pay(o);
    assert.equal(v.body.refund.status, "owed");
  } finally {
    h.razorpay().__mock.fail.paymentsRefund = false;
  }
  const list = (await h.api("GET", "/booking/data", { token: GT })).body.data;
  const mine = list.find((x) => String(x._id) === String(b._id));
  assert.ok(mine, "listed although it was never paid for as a booking");
  assert.equal(mine.refund.status, "owed");
  assert.equal(mine.status, "cancelled");
});

test("a request an admin is reviewing never expires on its own; 'keep' gives the host a fresh deadline", async () => {
  const { b, o } = await checkout({ manual: true });
  await pay(o);
  await Booking().updateOne({ _id: b._id }, { $set: { needsAttention: "inventory_conflict", requestExpiresAt: new Date(Date.now() - 60_000), requestRemindAt: new Date(Date.now() - 60_000) } });
  h.resetEmails();
  await require("../../services/bookingMaintenance").run({ now: new Date() });
  let bk = await Booking().findById(b._id).lean();
  assert.equal(bk.status, "pending", "not expired");
  assert.equal(h.sentEmails().filter((m) => m.recipientEmail === HOST.email).length, 0, "no reminder either");
  const r = await h.api("PATCH", "/booking/admin/attention/resolve", { token: AT, body: { bookingId: b._id, resolution: "keep" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  bk = await Booking().findById(b._id).lean();
  assert.equal(bk.needsAttention, null);
  assert.ok(new Date(bk.requestExpiresAt) > new Date(Date.now() + 23 * 3600_000), "a fresh 24 h for the host");
});
