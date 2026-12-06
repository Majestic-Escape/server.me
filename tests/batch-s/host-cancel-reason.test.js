// A host cancelling a confirmed stay (owner request 2026-12-06, Airbnb's rule):
// the guest gets a full refund and sees the host's reason; the stay's nights go
// straight to a host calendar block (no moment they are bookable) that only an
// admin can reopen. A declined request or an admin cancel blocks nothing.
// The guest's booking read carries its timeline.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const BookingNight = () => require("../../models/BookingNight");

let G, GT, G2T, HOST, HT, AT;
test.before(async () => {
  await h.start();
  G = await h.makeUser({ firstName: "Priya" });
  GT = h.userToken(G);
  G2T = h.userToken(await h.makeUser({ firstName: "Second" }));
  HOST = await h.makeUser({ role: "host", firstName: "Rahul" });
  HT = h.userToken(HOST);
  AT = h.adminToken(await h.makeAdmin());
});
test.after(async () => h.stop());

let start = 500;
let seq = 0;
async function paid({ manual = false, nights = 2 } = {}) {
  const L = await h.makeListing(HOST, { bookingType: { manual }, cancellationType: { moderate: true } });
  const from = (start += 5);
  const b = (await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: h.day(from), checkOut: h.day(from + nights) }) })).body.data;
  const o = (await h.api("POST", "/payment/create-order", { token: GT, body: { bookingId: b._id, amount: b.quote.totalPaise } })).body.data;
  const p = h.razorpay().__registerPayment({ id: `pay_hc${++seq}`, order_id: o.id, amount: o.amount, currency: "INR", status: "captured", method: "upi" });
  const v = await h.api("POST", "/payment/verify-payment", { token: GT, body: { razorpay_order_id: o.id, razorpay_payment_id: p.id, razorpay_signature: h.signature(o.id, p.id) } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  await h.api("POST", "/booking/updateStatus", { token: GT, body: { bookingId: b._id } });
  return { L, b, from, nights, amount: o.amount };
}
const terminate = (b, body = {}, token = HT) => h.api("PATCH", "/booking/host/terminate", { token, body: { bookingId: b._id, ...body } });
const blocksOf = (L) => Booking().find({ propertyId: L._id, action: "host", status: { $nin: ["cancelled", "rejected"] } }).lean();
const rebook = (x) => h.api("POST", "/booking/", { token: G2T, body: h.bookingBody(x.L, { checkIn: h.day(x.from), checkOut: h.day(x.from + x.nights) }) });

test("the guest's booking read carries its timeline", async () => {
  const x = await paid();
  const r = await h.api("GET", `/booking/${x.b._id}`, { token: GT });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.timeline.map((s) => `${s.key}:${s.state}`), ["paid:done", "confirmed:done", "checkin:next", "checkout:next"]);
  const asHost = await h.api("GET", `/booking/${x.b._id}`, { token: HT });
  assert.equal(asHost.body.data.timeline, undefined, "hosts keep their current shape");
});

test("host cancels with a reason: full refund, reason recorded, nights handed to a block, nobody can book them", async () => {
  const x = await paid();
  const r = await terminate(x.b, { reason: "dates_unavailable" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refund.amount, x.amount / 100);
  const bk = await Booking().findById(x.b._id).lean();
  assert.equal(bk.status, "cancelled");
  assert.equal(bk.closedReason, "host_cancelled");
  assert.equal(bk.hostCancelReason, "dates_unavailable");
  const blocks = await blocksOf(x.L);
  assert.equal(blocks.length, 1);
  assert.equal(String(blocks[0].blockFor), String(x.b._id));
  assert.equal(new Date(blocks[0].checkIn).getTime(), new Date(bk.checkIn).getTime());
  assert.equal(new Date(blocks[0].checkOut).getTime(), new Date(bk.checkOut).getTime());
  assert.equal(await BookingNight().countDocuments({ bookingId: blocks[0]._id, kind: "block" }), x.nights);
  assert.equal(await BookingNight().countDocuments({ bookingId: x.b._id }), 0);
  assert.equal((await rebook(x)).status, 409, "the dates are not bookable");
  // the guest sees who cancelled and why
  const g = await h.api("GET", `/booking/${x.b._id}`, { token: GT });
  const closed = g.body.data.timeline.find((s) => s.key === "closed");
  assert.equal(closed.by, "host");
  assert.equal(closed.hostReason, "dates_unavailable");
  assert.equal(g.body.data.hostCancelReason, "dates_unavailable");
});

test("the host cannot reopen nights blocked by their own cancellation; an admin can", async () => {
  const x = await paid({ nights: 1 });
  assert.equal((await terminate(x.b, { reason: "property_issue" })).status, 200);
  const host = await h.api("POST", `/booking/unblock-dates/${x.L._id}`, { token: HT, body: { selectedDate: h.day(x.from) } });
  assert.equal(host.status, 409, JSON.stringify(host.body));
  assert.equal(host.body.code, "HOST_CANCEL_BLOCK");
  assert.equal((await blocksOf(x.L)).length, 1);
  const admin = await h.api("POST", `/booking/unblock-dates/${x.L._id}`, { token: AT, body: { selectedDate: h.day(x.from) } });
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
  assert.equal((await rebook(x)).status, 201, "reopened by Majestic");
});

test("an old client without a reason, or with free text, still cancels (and still blocks); only a known code is stored", async () => {
  const x = await paid();
  const ok = await terminate(x.b);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await Booking().findById(x.b._id).lean()).hostCancelReason, undefined);
  assert.equal((await blocksOf(x.L)).length, 1);
  const y = await paid();
  const free = await terminate(y.b, { reason: "<b>cheaper elsewhere</b>" });
  assert.equal(free.status, 200, JSON.stringify(free.body));
  assert.equal((await Booking().findById(y.b._id).lean()).hostCancelReason, undefined, "free text is never stored or shown");
  assert.equal((await blocksOf(y.L)).length, 1);
});

test("declining a request or an admin cancel blocks nothing: the dates open again", async () => {
  const req = await paid({ manual: true });
  const d = await h.api("PATCH", "/booking/host/cancel", { token: HT, body: { bookingId: req.b._id, reason: "dates_unavailable" } });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal((await Booking().findById(req.b._id).lean()).status, "rejected");
  assert.equal((await blocksOf(req.L)).length, 0);
  assert.equal((await rebook(req)).status, 201);

  const x = await paid();
  const a = await h.api("PATCH", "/booking/admin/cancel", { token: AT, body: { bookingId: x.b._id } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal((await blocksOf(x.L)).length, 0);
  assert.equal((await rebook(x)).status, 201);
});

test("the confirmed branch of /host/cancel is a host cancellation too: reason kept, dates blocked", async () => {
  const x = await paid();
  const r = await h.api("PATCH", "/booking/host/cancel", { token: HT, body: { bookingId: x.b._id, reason: "emergency" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const bk = await Booking().findById(x.b._id).lean();
  assert.equal(bk.closedReason, "host_cancelled");
  assert.equal(bk.hostCancelReason, "emergency");
  assert.equal((await blocksOf(x.L)).length, 1);
});

test("a guest cancelling their own stay never creates a block", async () => {
  const x = await paid();
  const r = await h.api("PATCH", "/booking/user/terminate", { token: GT, body: { bookingId: x.b._id } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await blocksOf(x.L)).length, 0);
});

test("a crash before the block is made: the nights stay held, and booking maintenance makes the block (once)", async () => {
  const x = await paid();
  const B = Booking();
  const realCreate = B.create;
  B.create = async () => {
    throw new Error("simulated crash");
  };
  let r;
  try {
    r = await terminate(x.b, { reason: "dates_unavailable" });
  } finally {
    B.create = realCreate;
  }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await BookingNight().countDocuments({ bookingId: x.b._id }), x.nights, "nights still held by the cancelled stay");
  assert.equal((await rebook(x)).status, 409, "never bookable meanwhile");
  const closure = require("../../services/bookingClosure");
  const later = new Date(Date.now() + 10 * 60_000);
  await closure.reconcile({ now: later });
  await closure.reconcile({ now: later });
  const blocks = await blocksOf(x.L);
  assert.equal(blocks.length, 1, "exactly one block");
  assert.equal(await BookingNight().countDocuments({ bookingId: blocks[0]._id }), x.nights);
  assert.equal(await BookingNight().countDocuments({ bookingId: x.b._id }), 0);
  assert.ok((await B.findById(x.b._id).lean()).closeSettledAt, "settled after the block");
  assert.equal((await rebook(x)).status, 409);
});

test("a block made but the hand-over lost: maintenance finishes the hand-over into the same block", async () => {
  const x = await paid();
  const inv = require("../../services/inventory");
  const realTransfer = inv.transferNights;
  inv.transferNights = async () => {
    throw new Error("simulated crash");
  };
  try {
    assert.equal((await terminate(x.b, { reason: "other" })).status, 200);
  } finally {
    inv.transferNights = realTransfer;
  }
  assert.equal((await blocksOf(x.L)).length, 1);
  assert.equal((await rebook(x)).status, 409);
  await require("../../services/bookingClosure").reconcile({ now: new Date(Date.now() + 10 * 60_000) });
  const blocks = await blocksOf(x.L);
  assert.equal(blocks.length, 1, "no second block");
  assert.equal(await BookingNight().countDocuments({ bookingId: blocks[0]._id }), x.nights);
  assert.equal((await rebook(x)).status, 409);
});
