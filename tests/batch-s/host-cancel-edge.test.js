// Edge cases around a host cancelling a confirmed stay (found by an independent review of the shipped feature):
//  - a host terminating one of their OWN calendar blocks must not create a second block or refund anything;
//  - two host cancels at once, or a host cancel racing the guest's own cancel: exactly one outcome, one block at most;
//  - a legacy confirmed stay with no night-ledger rows: the block still closes the dates for search, check-dates and checkout;
//  - the host's "active bookings" list never shows a host block as a booking.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const BookingNight = () => require("../../models/BookingNight");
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

let start = 900;
let seq = 0;
async function paid({ nights = 2 } = {}) {
  const L = await h.makeListing(HOST, { bookingType: { manual: false }, cancellationType: { flexible: true } });
  const from = (start += 5);
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + nights) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  const p = h.razorpay().__registerPayment({ id: `pay_edge${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  const v = await h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal((await h.api("POST", "/booking/updateStatus", { token: GT, body: { bookingId: b._id } })).status, 200);
  return { L, b, rp: p, from, nights };
}
const hostCancel = (b) => h.api("PATCH", "/booking/host/terminate", { token: HT, body: { bookingId: b._id, reason: "dates_unavailable" } });
const guestCancel = (b) => h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: b._id } });
const blocksFor = (id) => Booking().find({ blockFor: id }).lean();
const refundsAt = (rpId) => [...rzp().refunds.values()].filter((r) => r.payment_id === rpId && r.status !== "failed");
const rebook = (x) => h.api("POST", "/booking/", { token: h.userToken(G), body: h.bookingBody(x.L, { checkIn: h.day(x.from), checkOut: h.day(x.from + x.nights) }) });

test("a host terminating one of their own calendar blocks: no second block, no refund, no mail", async () => {
  const L = await h.makeListing(HOST);
  const from = (start += 5);
  const blk = (await h.api("POST", "/booking/", { token: HT, body: { ...h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + 1) }), action: "host" } })).body.data;
  assert.equal(await BookingNight().countDocuments({ bookingId: blk._id }), 1);
  h.resetEmails();
  const r = await hostCancel(blk);
  assert.ok([200, 409].includes(r.status), `answered ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  assert.equal((await blocksFor(blk._id)).length, 0, "closing a block never makes another block");
  assert.equal(h.sentEmails().length, 0, "nobody is mailed about a calendar block");
  // whatever the answer, the ledger and the block agree: closed = nights open, refused = nights held
  const after = await Booking().findById(blk._id).lean();
  const held = await BookingNight().countDocuments({ bookingId: blk._id });
  assert.equal(after.status === "cancelled", held === 0, `status ${after.status}, held nights ${held}`);
});

test("two host cancels at once: one wins, one block, the nights belong to it, one refund", async () => {
  const x = await paid();
  const [a, b] = await Promise.all([hostCancel(x.b), hostCancel(x.b)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], `${a.status} ${b.status}`);
  const blocks = await blocksFor(x.b._id);
  assert.equal(blocks.length, 1, "exactly one block");
  assert.equal(await BookingNight().countDocuments({ bookingId: blocks[0]._id, kind: "block" }), x.nights);
  assert.equal(await BookingNight().countDocuments({ bookingId: x.b._id }), 0);
  assert.equal(refundsAt(x.rp.id).length, 1, "refunded once");
  assert.equal((await rebook(x)).status, 409, "still not bookable");
});

test("a host cancel racing the guest's own cancel: exactly one outcome, and the nights match it", async () => {
  for (let round = 0; round < 4; round++) {
    const x = await paid();
    const [hostSide, guestSide] = await Promise.all([hostCancel(x.b), guestCancel(x.b)]);
    assert.deepEqual([hostSide.status, guestSide.status].sort(), [200, 409], `round ${round}: ${hostSide.status} ${guestSide.status}`);
    const bk = await Booking().findById(x.b._id).lean();
    const blocks = await blocksFor(x.b._id);
    if (bk.closedReason === "host_cancelled") {
      assert.equal(blocks.length, 1, `round ${round}: the host won, so one block`);
      assert.equal(await BookingNight().countDocuments({ bookingId: blocks[0]._id }), x.nights);
      assert.equal((await rebook(x)).status, 409);
    } else {
      assert.equal(bk.closedReason, "guest_cancelled");
      assert.equal(blocks.length, 0, `round ${round}: the guest won, so no block`);
      assert.equal(await BookingNight().countDocuments({ bookingId: x.b._id }), 0);
      assert.equal((await rebook(x)).status, 201, "the dates are open again");
    }
    assert.equal(refundsAt(x.rp.id).length, 1, `round ${round}: refunded once`);
  }
});

test("a legacy stay with no night-ledger rows: the host cancel still closes the dates for search, check-dates and checkout", async () => {
  const x = await paid();
  await BookingNight().deleteMany({ bookingId: x.b._id }); // what a booking made before the ledger looks like
  assert.equal((await hostCancel(x.b)).status, 200);
  const [blk] = await blocksFor(x.b._id);
  assert.ok(blk);
  assert.equal(await BookingNight().countDocuments({ bookingId: blk._id, kind: "block" }), x.nights, "the block now holds the ledger rows");
  const s = await h.api("GET", `/properties/search-properties?from=${h.day(x.from)}&to=${h.day(x.from + 1)}&limit=50`);
  assert.equal((s.body.data || []).some((l) => String(l._id) === String(x.L._id)), false, "search does not offer it");
  const cd = await h.api("GET", `/booking/check-dates/${x.L._id}`);
  assert.ok(cd.body.data.includes(h.day(x.from)));
  assert.equal((await rebook(x)).status, 409);
});

test("the host's active-bookings list shows the stay in progress, never a host block", async () => {
  const L = await h.makeListing(HOST);
  const day = (n) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + n);
    d.setUTCHours(0, 0, 0, 0);
    return d;
  };
  const base = { hostId: HOST._id, propertyId: L._id, source: "local", price: 1, subTotal: 1, checkIn: day(-1), checkOut: day(1), status: "confirmed", paymentStatus: "paid" };
  const stay = await Booking().create({ ...base, userId: G._id, action: "user" });
  const block = await Booking().create({ ...base, userId: HOST._id, action: "host" });
  const r = await h.api("GET", "/booking/filter-active-bookings", { token: HT });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  const ids = (r.body.data || []).map((b) => String(b._id));
  assert.ok(ids.includes(String(stay._id)), "the real stay in progress is listed");
  assert.ok(!ids.includes(String(block._id)), "a host block is not a booking");
});
