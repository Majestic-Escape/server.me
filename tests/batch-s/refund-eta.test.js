// What the guest is told about a refund must match what Razorpay actually did (owner request 2026-12-06):
//  - "instant" (UPI / netbanking where supported): within minutes;
//  - "normal" (anything else, and what Razorpay's test mode does even for `optimum`): 5 to 7 working days;
//  - speed unknown: never promise minutes;
// and the destination is the guest's own payment method. The speed asked for is a setting (default: optimum).
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const refunds = () => require("../../services/refunds");
const Payment = () => require("../../models/Payment");
const rzp = () => h.razorpay().__mock;

let G, GT, HOST, HT;
test.before(async () => {
  await h.start();
  G = await h.makeUser({ firstName: "Priya" });
  GT = h.userToken(G);
  HOST = await h.makeUser({ role: "host", firstName: "Rahul" });
  HT = h.userToken(HOST);
});
test.after(async () => h.stop());

let start = 700;
let seq = 0;
async function paid({ method = "upi" } = {}) {
  const L = await h.makeListing(HOST, { bookingType: { manual: false }, cancellationType: { flexible: true } });
  const from = (start += 4);
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + 2) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  const p = h.razorpay().__registerPayment({ id: `pay_eta${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method });
  const v = await h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal((await h.api("POST", "/booking/updateStatus", { token: GT, body: { bookingId: b._id } })).status, 200);
  return { L, b, rp: p };
}
const guestCancel = (b) => h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: b._id } });
const hostCancel = (b) => h.api("PATCH", "/booking/host/terminate", { token: HT, body: { bookingId: b._id } });
const lastRefund = (rpId) => [...rzp().refunds.values()].filter((r) => r.payment_id === rpId).pop();
async function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) old[k] = process.env[k];
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) (old[k] === undefined ? delete process.env[k] : (process.env[k] = old[k]));
  }
}

test("the sentence: instant says minutes, normal says 5 to 7 working days, unknown never promises minutes; where it goes follows the method", () => {
  const T = (over) => refunds().refundText({ status: "processed", amountPaise: 351000, refundId: "rfnd_1", ...over }, "guest");
  const instantUpi = T({ speed: "instant", method: "upi" });
  assert.match(instantUpi, /refunded ₹3,510 to the UPI account you paid from \(refund ID rfnd_1\)/);
  assert.match(instantUpi, /within minutes/);
  assert.doesNotMatch(instantUpi, /working days/);
  const normalCard = T({ speed: "normal", method: "card" });
  assert.match(normalCard, /to the card you paid with/);
  assert.match(normalCard, /5 to 7 working days/);
  assert.doesNotMatch(normalCard, /minutes/);
  const unknown = T({});
  assert.match(unknown, /to your original payment method/);
  assert.match(unknown, /5 to 7 working days/);
  assert.doesNotMatch(unknown, /minutes/);
  assert.match(T({ speed: "normal", method: "netbanking" }), /to the bank account you paid from/);
  assert.match(T({ speed: "normal", method: "wallet" }), /to your wallet/);
  // a refund still at the bank
  const pending = refunds().refundText({ status: "pending", amountPaise: 351000, refundId: "rfnd_1", speed: "normal", method: "card" }, "guest");
  assert.match(pending, /has been started \(refund ID rfnd_1\)/);
  assert.match(pending, /5 to 7 working days/);
  // hosts and admins keep their short sentences
  assert.equal(refunds().refundText({ status: "processed", amountPaise: 351000 }, "host"), "The guest has been refunded ₹3,510 in full.");
});

test("instant at Razorpay: the answer, the stored refund and the guest's mail say minutes and name the UPI account", async () => {
  const x = await paid({ method: "upi" });
  rzp().speedProcessed = "instant";
  h.resetEmails();
  try {
    const r = await guestCancel(x.b);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.refund.status, "processed");
    assert.equal(r.body.refund.speed, "instant");
    assert.equal(r.body.refund.method, "upi");
    assert.match(r.body.refund.where, /UPI account you paid from/);
    assert.match(r.body.refund.eta, /within minutes/);
  } finally {
    rzp().speedProcessed = "normal";
  }
  const p = await Payment().findOne({ bookingId: x.b._id }).lean();
  assert.equal(p.refundDue.speed, "instant");
  const mail = h.sentEmails().find((m) => m.recipientEmail === G.email);
  assert.match(mail.params.refundText, /UPI account you paid from/);
  assert.match(mail.params.refundText, /within minutes/);
  // the booking page's timeline carries the same words
  const g = await h.api("GET", `/booking/${x.b._id}`, { token: GT });
  const step = g.body.data.timeline.find((s) => s.key === "refund_completed");
  assert.equal(step.speed, "instant");
  assert.match(step.eta, /within minutes/);
  assert.equal(g.body.data.refund.speed, "instant");
});

test("normal at Razorpay (what test mode does even for optimum): 5 to 7 working days, never minutes", async () => {
  const x = await paid({ method: "card" });
  h.resetEmails();
  const r = await hostCancel(x.b);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refund.speed, "normal");
  assert.equal(r.body.refund.method, "card");
  assert.match(r.body.refund.where, /card you paid with/);
  assert.match(r.body.refund.eta, /5 to 7 working days/);
  const mail = h.sentEmails().find((m) => m.recipientEmail === G.email);
  assert.match(mail.params.refundText, /card you paid with/);
  assert.doesNotMatch(mail.params.refundText, /minutes/);
  const g = await h.api("GET", `/booking/${x.b._id}`, { token: GT });
  assert.match(g.body.data.timeline.find((s) => s.key === "refund_completed").eta, /5 to 7 working days/);
});

test("a refund pending at the bank is re-read: the speed Razorpay finally used is stored", async () => {
  const x = await paid({ method: "upi" });
  rzp().refundStatus = "pending";
  rzp().speedProcessed = "instant";
  try {
    assert.equal((await guestCancel(x.b)).status, 200);
  } finally {
    rzp().refundStatus = "processed";
    rzp().speedProcessed = "normal";
  }
  const row = await Payment().findOne({ bookingId: x.b._id });
  assert.equal(row.refundDue.status, "pending");
  assert.equal(row.refundDue.speed, "instant");
  // the instant refund fell back to normal and the bank confirmed it
  const entity = lastRefund(x.rp.id);
  entity.status = "processed";
  entity.speed_processed = "normal";
  await refunds().poll(row._id, { now: new Date(Date.now() + 40 * 60_000) });
  const after = await Payment().findById(row._id).lean();
  assert.equal(after.refundDue.status, "processed");
  assert.equal(after.refundDue.speed, "normal");
});

test("the speed asked for: optimum by default; REFUND_SPEED applies to all; REFUND_SPEED_GUEST_CANCEL only to refunds the guest asked for; a bad value falls back to optimum", async () => {
  const speedOfGuestCancel = async () => {
    const x = await paid();
    assert.equal((await guestCancel(x.b)).status, 200);
    return lastRefund(x.rp.id).speed_requested;
  };
  const speedOfHostCancel = async () => {
    const x = await paid();
    assert.equal((await hostCancel(x.b)).status, 200);
    return lastRefund(x.rp.id).speed_requested;
  };
  assert.equal(await speedOfGuestCancel(), "optimum", "default");
  await withEnv({ REFUND_SPEED: "normal" }, async () => {
    assert.equal(await speedOfGuestCancel(), "normal");
    assert.equal(await speedOfHostCancel(), "normal");
  });
  await withEnv({ REFUND_SPEED: "optimum", REFUND_SPEED_GUEST_CANCEL: "normal" }, async () => {
    assert.equal(await speedOfGuestCancel(), "normal", "the guest's own cancellation is free");
    assert.equal(await speedOfHostCancel(), "optimum", "a host cancellation (the guest did nothing wrong) stays instant");
  });
  await withEnv({ REFUND_SPEED: "bogus", REFUND_SPEED_GUEST_CANCEL: "instant-please" }, async () => {
    assert.equal(await speedOfGuestCancel(), "optimum");
  });
});
