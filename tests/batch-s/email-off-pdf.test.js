// While platform emails are off the booking mails are dropped, so building
// their invoice and guest-list PDFs (two headless-Chromium renders per paid
// booking) would be pure waste of CPU and memory. They must be skipped, and
// built as before when emails are on.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const h = require("./setup");

let U, T, HOST, AT, dayBase = 700, paySeq = 0, pdfCalls = 0;
const pdfPath = () => require.resolve("../../utils/generateInvoicePDF");
const setSwitch = async (body) => assert.equal((await h.api("PATCH", "/admin/email-control", { token: AT, body })).status, 200);
const sign = (raw) => crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_KEY).update(raw).digest("hex");

async function paidInstantBooking() {
  const L = await h.makeListing(HOST, {}); // an instant-book listing: the paid webhook confirms it and sends the voucher mails
  dayBase += 10;
  const b = await h.api("POST", "/booking/", { token: T, body: h.bookingBody(L, { checkIn: h.day(dayBase), checkOut: h.day(dayBase + 2) }) });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  const booking = b.body.data;
  const o = await h.api("POST", "/payment/create-order", { token: T, body: { bookingId: booking._id, userId: String(U._id), currency: "INR", amount: booking.quote.totalPaise, propertyId: booking.propertyId } });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  paySeq += 1;
  const payment = h.razorpay().__registerPayment({ id: `pay_pdf${paySeq}`, order_id: o.body.data.id, amount: o.body.data.amount, currency: "INR", status: "captured", method: "upi" });
  const raw = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: payment } } });
  const res = await fetch(`${h.baseUrl()}/paymentforpayout/payout/update`, { method: "POST", headers: { "content-type": "application/json", "x-razorpay-signature": sign(raw) }, body: raw });
  assert.equal(res.status, 200);
  // the voucher mails start after the answer: wait until they have either been sent or been dropped
  for (let i = 0; i < 40; i++) {
    await h.sleep(100);
    const fresh = await require("../../models/Booking").findById(booking._id).lean();
    if (((fresh.notifications && fresh.notifications.sent) || []).length >= 4) break;
  }
  return booking;
}

test.before(async () => {
  await h.start();
  U = await h.makeUser();
  T = h.userToken(U);
  HOST = await h.makeUser({ role: "host" });
  AT = h.adminToken(await h.makeAdmin());
  require(pdfPath()); // load it, then count the renders
  require.cache[pdfPath()].exports = async (html) => {
    pdfCalls += 1;
    return Buffer.from(`%PDF-1.4 stub ${html.length}`);
  };
});
test.after(async () => h.stop());
test.beforeEach(async () => {
  pdfCalls = 0;
  h.resetEmails();
  await require("../../models/SiteSetting").collection.deleteMany({ _id: "email_control" });
  require("../../services/emailControl").__resetCache();
});

test("emails on: the voucher mails are sent and the two PDFs are built, as before", async () => {
  await paidInstantBooking();
  assert.equal(pdfCalls, 2, "invoice + guest list");
  assert.equal(h.sentEmails().filter((e) => e.templateId).length, 4, "host, guest and two admins");
});

test("emails off: the voucher mails are dropped and no PDF is built", async () => {
  await setSwitch({ enabled: false });
  await paidInstantBooking();
  assert.equal(pdfCalls, 0, "no Chromium render for mail that will not be sent");
  assert.equal(h.sentEmails().length, 0, "nothing was sent");
});

test("emails off, sign-in codes unticked: still no PDF (the switch is read, not assumed)", async () => {
  await setSwitch({ enabled: false, keepSignInCodes: false });
  await paidInstantBooking();
  assert.equal(pdfCalls, 0);
  await setSwitch({ enabled: true });
  await paidInstantBooking();
  assert.equal(pdfCalls, 2, "back on: built again");
});
