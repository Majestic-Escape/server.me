// Razorpay takes at most ₹5,00,000 in one payment (an account's default cap). A stay
// above it can never be paid: the guest is told so (not "try again"), and the unpayable
// hold gives its nights back at once, so the same guest can book fewer nights straight away.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const BookingNight = () => require("../../models/BookingNight");
const Payment = () => require("../../models/Payment");

let GT, HOST;
test.before(async () => {
  await h.start();
  GT = h.userToken(await h.makeUser({ firstName: "Asha", lastName: "Bigstay", email: "asha.bigstay@test.local", phoneNumber: "9876500011" }));
  HOST = await h.makeUser({ role: "host", firstName: "Vik", lastName: "Villa" });
  h.razorpay().__mock.maxAmountPaise = 50_000_000; // ₹5,00,000
});
test.after(async () => {
  h.razorpay().__mock.maxAmountPaise = null;
  await h.stop();
});

async function hold(L, from, nights) {
  const r = await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + nights) }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data;
}
const order = (b) => h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } });

test("a stay above Razorpay's per-payment cap: a clear code, the hold released, fewer nights bookable at once", async () => {
  const L = await h.makeListing(HOST, { basePrice: 70000 });
  const big = await hold(L, 300, 7);
  assert.ok(big.quote.totalPaise > 50_000_000, `7 nights cost ${big.quote.totalPaise} paise`);
  const r = await order(big);
  assert.equal(r.status, 422, JSON.stringify(r.body));
  assert.equal(r.body.code, "AMOUNT_OVER_LIMIT");
  const after = await Booking().findById(big._id).lean();
  assert.equal(after.status, "cancelled");
  assert.equal(after.closedReason, "hold_cancelled");
  assert.equal(await BookingNight().countDocuments({ bookingId: big._id }), 0, "its nights are free again");
  assert.equal(await Payment().countDocuments({ bookingId: big._id }), 0, "no order row left behind");
  // the same guest, 5 of those nights: bookable and payable straight away
  const small = await hold(L, 300, 5);
  assert.ok(small.quote.totalPaise <= 50_000_000);
  const o = await order(small);
  assert.equal(o.status, 200, JSON.stringify(o.body));
});

test("the team gets the lead (guest contact, stay, total), at most once a day per guest and listing", async () => {
  h.resetEmails();
  const L = await h.makeListing(HOST, { basePrice: 70000, title: "Casa Lead Villa" });
  const a = await hold(L, 400, 7);
  assert.equal((await order(a)).status, 422);
  const leads = () => h.sentEmails().filter((m) => /above the online payment limit/i.test(m.subject || ""));
  assert.equal(leads().length, 2, "one mail per ops address");
  const text = leads()[0].params.message;
  for (const part of ["Asha Bigstay", "asha.bigstay@test.local", "9876500011", "Casa Lead Villa", h.day(400), h.day(407), "7 nights", `₹${(a.quote.totalPaise / 100).toLocaleString("en-IN")}`]) {
    assert.ok(text.includes(part), `the alert names ${part}: ${text}`);
  }
  assert.deepEqual(leads().map((m) => m.recipientEmail).sort(), ["admin1@test.local", "admin2@test.local"]);
  // the same guest tries again the same day: the team already knows
  const b = await hold(L, 400, 7);
  assert.equal((await order(b)).status, 422);
  assert.equal(leads().length, 2, "no second alert within a day");
});

test("any other gateway failure still says ORDER_FAILED and keeps the hold for a retry", async () => {
  const L = await h.makeListing(HOST, { basePrice: 5000 });
  const b = await hold(L, 340, 2);
  h.razorpay().__mock.fail.ordersCreate = true;
  try {
    const r = await order(b);
    assert.equal(r.status, 502, JSON.stringify(r.body));
    assert.equal(r.body.code, "ORDER_FAILED");
  } finally {
    h.razorpay().__mock.fail.ordersCreate = false;
  }
  assert.equal((await Booking().findById(b._id).lean()).status, "pending");
  assert.ok((await BookingNight().countDocuments({ bookingId: b._id })) > 0, "hold kept");
  assert.equal((await order(b)).status, 200, "the retry works");
});

test("orders failing at Razorpay for any other reason alert the team, at most once an hour", async () => {
  h.resetEmails();
  // the test above already used this hour's alert: start from a quiet hour
  await Booking().updateMany({}, { $set: { "notifications.orderFailedAlertAt": null } });
  const alerts = () => h.sentEmails().filter((m) => /could not start a payment/i.test(m.subject || ""));
  const L = await h.makeListing(HOST, { basePrice: 5000 });
  h.razorpay().__mock.fail.ordersCreate = true;
  try {
    const a = await hold(L, 360, 2);
    assert.equal((await order(a)).status, 502);
    assert.equal(alerts().length, 2, "one mail per ops address");
    assert.ok(alerts()[0].params.message.includes("mock: razorpay orders.create failed"), "Razorpay's own words are in the alert");
    const b = await hold(L, 365, 2);
    assert.equal((await order(b)).status, 502);
    assert.equal(alerts().length, 2, "an outage does not flood the inbox");
  } finally {
    h.razorpay().__mock.fail.ordersCreate = false;
  }
});
