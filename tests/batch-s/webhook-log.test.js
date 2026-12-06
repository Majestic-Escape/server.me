// Incoming Razorpay webhooks (POST /paymentforpayout/payout/update): one log
// row per delivery with the signature result, the outcome, how it arrived (headers,
// address, size) and the whole payload as Razorpay sent it, with the payer's and the
// host's contact details MASKED and never a card number, CVV or full bank account
// number (services/logCapture.js scrubWebhook). A delivery that did not verify keeps what
// it sent (masked) but is never read as an event. A failing log write never changes the
// answer Razorpay gets. Node's test runner + in-memory replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const h = require("./setup");

const WebhookLog = () => require("../../models/WebhookLog");
const opsLog = () => require("../../services/opsLog");
const Payment = () => require("../../models/Payment");

let U, T, HOST, dayBase = 400, paySeq = 0;

const rows = async () => {
  await opsLog().flush();
  return WebhookLog().find().sort({ at: 1, _id: 1 }).lean();
};
const sign = (raw) => crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_KEY).update(raw).digest("hex");
async function post(body, { signature, headers = {}, rawBody } = {}) {
  const raw = rawBody !== undefined ? rawBody : JSON.stringify(body);
  const res = await fetch(`${h.baseUrl()}/paymentforpayout/payout/update`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(signature === null ? {} : { "x-razorpay-signature": signature ?? sign(raw) }), ...headers },
    body: raw,
  });
  return { status: res.status, text: await res.text(), bytes: Buffer.byteLength(raw) };
}

// the personal and bank details a real Razorpay entity carries, which must reach the log masked or not at all
const PII = { email: "guest.pii@example.com", contact: "+919876543210", vpa: "guest@okhdfcbank", card: { last4: "4242", network: "Visa", name: "Asha Kulkarni", number: "4111111111111111", cvv: "123" }, notes: { who: "Asha Kulkarni" } };
const BANK = { fund_account: { contact: { name: "Hana Host", email: "host.pii@example.com", contact: "9812345602" }, bank_account: { name: "Hana Host", ifsc: "HDFC0001234", account_number: "50100234567890" } } };
// what must never be stored as it was received: the raw contact details, a full card or bank account number
const SECRETS = ["guest.pii@example.com", "9876543210", "guest@okhdfcbank", "4111111111111111", "host.pii@example.com", "9812345602", "50100234567890"];
const leaks = (value) => SECRETS.filter((s) => JSON.stringify(value).includes(s));

async function freshBooking() {
  const L = await h.makeListing(HOST, {});
  dayBase += 10;
  const r = await h.api("POST", "/booking/", { token: T, body: h.bookingBody(L, { checkIn: h.day(dayBase), checkOut: h.day(dayBase + 2) }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data;
}
async function openOrder(booking) {
  const r = await h.api("POST", "/payment/create-order", { token: T, body: { bookingId: booking._id, userId: String(U._id), currency: "INR", amount: booking.quote.totalPaise, propertyId: booking.propertyId } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
}
function fakePayment(order, over = {}) {
  paySeq += 1;
  return h.razorpay().__registerPayment({ id: `pay_wlog${paySeq}`, order_id: order.id, amount: order.amount, currency: "INR", status: "captured", method: "upi", ...over });
}

test.before(async () => {
  await h.start();
  U = await h.makeUser();
  T = h.userToken(U);
  HOST = await h.makeUser({ role: "host" });
});
test.after(async () => h.stop());
test.beforeEach(async () => {
  await opsLog().flush();
  await WebhookLog().deleteMany({});
  opsLog().__resetBudgets();
  delete process.env.WEBHOOK_LOG_REJECTED_DAILY_MAX;
});

test("a payment for an order this system never created: answered 200, logged as ignored, with the payload masked and how it arrived", async () => {
  const body = { event: "payment.captured", payload: { payment: { entity: { id: "pay_other1", order_id: "order_notours1", amount: 150000, currency: "INR", status: "captured", method: "upi", ...PII } } } };
  const r = await post(body, { headers: { "x-razorpay-event-id": "evt_abc123" } });
  assert.equal(r.status, 200);
  const [row] = await rows();
  assert.equal(row.provider, "razorpay");
  assert.equal(row.event, "payment.captured");
  assert.equal(row.eventId, "evt_abc123");
  assert.equal(row.signature, "valid");
  assert.equal(row.outcome, "ignored_unknown_order");
  assert.equal(row.httpStatus, 200);
  assert.equal(row.orderId, "order_notours1");
  assert.equal(row.paymentId, "pay_other1");
  assert.equal(row.amount, 150000);
  assert.equal(row.currency, "INR");
  assert.equal(row.bodyBytes, r.bytes);
  assert.ok(row.ms >= 0 && row.at instanceof Date);
  assert.deepEqual(row.summary.payment, { id: "pay_other1", order_id: "order_notours1", amount: 150000, currency: "INR", status: "captured", method: "upi" });
  assert.deepEqual(leaks(row), [], "no raw contact detail, card or bank number in the row");
  const entity = row.payload.payload.payment.entity;
  assert.equal(entity.email, "gu***@example.com");
  assert.equal(entity.contact, "********3210");
  assert.equal(entity.vpa, "gu***@okhdfcbank");
  assert.deepEqual(entity.card, { last4: "4242", network: "Visa", name: "[hidden]", number: "[hidden]", cvv: "[hidden]" });
  assert.equal(entity.notes.who, "Asha Kulkarni", "what the platform put in the notes is kept");
  assert.equal(row.payload.event, "payment.captured");
  assert.match(row.headers["content-type"], /application\/json/);
  assert.equal(row.headers["x-razorpay-signature"], undefined, "the signature header is never stored");
  assert.ok(row.ua && row.ua.length <= 300);
  assert.equal(row.host.split(":")[0].length > 0, true);
});

test("a delivery carries the id of its request, so the API request log row can be found", async () => {
  Object.assign(process.env, { REQUEST_LOG: "on", REQUEST_LOG_SAMPLE: "1" });
  opsLog().__resetConfig();
  try {
    await post({ event: "payment.captured", payload: { payment: { entity: { id: "pay_rid", order_id: "order_rid", amount: 1, currency: "INR" } } } });
    const [row] = await rows();
    assert.match(row.rid, /^[0-9a-f]{16}$/);
  } finally {
    process.env.REQUEST_LOG = "off";
    opsLog().__resetConfig();
  }
});

test("a real payment: processed once, then the same delivery again is logged as a duplicate", async () => {
  const booking = await freshBooking();
  const order = await openOrder(booking);
  const payment = fakePayment(order, PII);
  const body = { event: "payment.captured", payload: { payment: { entity: payment } } };
  assert.equal((await post(body)).status, 200);
  assert.equal((await post(body)).status, 200);
  const all = await rows();
  assert.deepEqual(all.map((r) => r.outcome), ["processed", "duplicate"]);
  assert.ok(all.every((r) => r.orderId === order.id && r.paymentId === payment.id && r.amount === order.amount));
  assert.deepEqual(leaks(all), []);
});

test("payout events keep the payout id and amount, never the host's bank or contact details; unknown events are noted", async () => {
  const entity = { id: "pout_wlog1", entity: "payout", amount: 880000, currency: "INR", status: "processed", utr: "UTR123456", mode: "IMPS", purpose: "payout", fund_account_id: "fa_x", ...BANK };
  assert.equal((await post({ event: "payout.processed", payload: { payout: { entity } } })).status, 200);
  assert.equal((await post({ event: "refund.created", payload: { refund: { entity: { id: "rfnd_1", amount: 1 } } } })).status, 200);
  const all = await rows();
  assert.deepEqual(all.map((r) => [r.event, r.outcome]), [["payout.processed", "no_match"], ["refund.created", "ignored_event"]]);
  assert.equal(all[0].payoutId, "pout_wlog1");
  assert.equal(all[0].amount, 880000);
  assert.equal(all[0].summary.payout.utr, "UTR123456");
  const fa = all[0].payload.payload.payout.entity.fund_account;
  assert.equal(fa.bank_account.account_number, "**********7890", "only the last four digits of the account");
  assert.equal(fa.bank_account.ifsc, "HDFC0001234");
  assert.equal(fa.contact.email, "ho***@example.com");
  assert.equal(fa.contact.contact, "******5602");
  assert.deepEqual(leaks(all), []);
});

test("rejected deliveries keep what was sent (masked) but are never read as events: bad signature, no signature, bad JSON", async () => {
  const body = { event: "payment.captured", payload: { payment: { entity: { id: "pay_forged", order_id: "order_x", ...PII } } } };
  const bad = await post(body, { signature: "0".repeat(64) });
  const none = await post(body, { signature: null });
  const raw = "this is not json";
  const notJson = await post(null, { rawBody: raw });
  assert.deepEqual([bad.status, none.status, notJson.status], [400, 400, 400]);
  const all = await rows();
  assert.deepEqual(all.map((r) => [r.signature, r.outcome, r.httpStatus]), [["invalid", "rejected_signature", 400], ["missing", "rejected_signature", 400], ["valid", "rejected_json", 400]]);
  assert.equal(all[0].bodyBytes, bad.bytes);
  for (const r of all) {
    assert.equal(r.summary, undefined);
    assert.equal(r.paymentId, undefined);
    assert.equal(r.event, undefined, "an unverified body is not read into the event columns");
  }
  for (const r of all.slice(0, 2)) {
    assert.equal(r.payload.payload.payment.entity.id, "pay_forged", "what the sender claimed, for the admin to look at");
    assert.equal(r.payload.payload.payment.entity.email, "gu***@example.com", "masked like any other payload");
  }
  assert.equal(all[2].payload, undefined);
  assert.equal(all[2].bodyPreview, "this is not json");
  assert.deepEqual(leaks(all), []);
});

test("a rejected delivery that is not JSON keeps a short, cleaned preview and nothing that looks like a secret", async () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiI2NGIwMDAwMDAwMDAwMDAwMDAwMDAwMDMifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
  await post(null, { rawBody: "x".repeat(5000) + "\r\nInjected: header" });
  await post(null, { rawBody: jwt });
  const [long, token] = await rows();
  assert.ok(long.bodyPreview.length <= 501 && !/[\r\n]/.test(long.bodyPreview));
  assert.equal(token.bodyPreview, "[token]");
});

test("forged deliveries have a daily budget; real ones never do", async () => {
  process.env.WEBHOOK_LOG_REJECTED_DAILY_MAX = "3";
  for (let i = 0; i < 8; i++) await post({ event: "x", n: i }, { signature: "bad" });
  assert.equal((await rows()).length, 3);
  const ok = { event: "payment.captured", payload: { payment: { entity: { id: "pay_real", order_id: "order_none", amount: 1, currency: "INR" } } } };
  await post(ok);
  const all = await rows();
  assert.equal(all.length, 4, "a verified delivery is logged whatever the budget");
  assert.equal(all[3].signature, "valid");
});

test("a processing failure answers 500 (so Razorpay retries) and is logged as an error with a bounded message", async () => {
  const model = Payment();
  const real = model.findOne;
  model.findOne = async () => {
    throw new Error(`database exploded ${"x".repeat(2000)}`);
  };
  try {
    const r = await post({ event: "payment.captured", payload: { payment: { entity: { id: "pay_err", order_id: "order_err", amount: 100, currency: "INR" } } } });
    assert.equal(r.status, 500);
  } finally {
    model.findOne = real;
  }
  const [row] = await rows();
  assert.equal(row.outcome, "error");
  assert.equal(row.httpStatus, 500);
  assert.match(row.error, /^database exploded/);
  assert.ok(row.error.length <= 300);
});

test("a mismatching payment is logged as refused", async () => {
  const booking = await freshBooking();
  const order = await openOrder(booking);
  const payment = fakePayment(order, { amount: order.amount - 100 }); // the wrong amount
  const r = await post({ event: "payment.captured", payload: { payment: { entity: payment } } });
  assert.equal(r.status, 200);
  assert.equal((await rows())[0].outcome, "refused");
});

test("a failing log write never changes the answer", async () => {
  const coll = WebhookLog().collection;
  const real = coll.insertOne;
  coll.insertOne = async () => {
    throw new Error("disk full");
  };
  try {
    const r = await post({ event: "payment.captured", payload: { payment: { entity: { id: "pay_w", order_id: "order_w", amount: 1, currency: "INR" } } } });
    assert.equal(r.status, 200);
    assert.equal((await post({ event: "x" }, { signature: "bad" })).status, 400);
    await opsLog().flush();
  } finally {
    coll.insertOne = real;
  }
});

test("what a forged delivery sent is kept small, so a flood of forged posts cannot fill the free database", async () => {
  const notes = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, `value ${i} ` + "v".repeat(240)]));
  await post({ event: "payment.captured", payload: { payment: { entity: { id: "pay_forged_big", notes } } } }, { signature: "0".repeat(64) });
  const [row] = await rows();
  assert.ok(Buffer.byteLength(JSON.stringify(row)) < 2200, `the row is ${Buffer.byteLength(JSON.stringify(row))} bytes`);
  assert.equal(row.payload._truncated, true, "a long body becomes a note and a preview");
  assert.ok(row.payload.size > 1000 && row.payload.preview.length <= 300);
  assert.ok(!JSON.stringify(row).includes("guest.pii@example.com"));
});
