// The guest's booking timeline (services/bookingTimeline.js): built only from
// what the booking and its payment record, never a step that did not happen.
const test = require("node:test");
const assert = require("node:assert/strict");
const { bookingTimeline } = require("../../services/bookingTimeline");

const NOW = new Date("2027-01-10T06:00:00Z");
const D = (s) => new Date(s);
const base = (over = {}) => ({
  status: "confirmed",
  paymentStatus: "paid",
  createdAt: D("2027-01-01T10:00:00Z"),
  checkIn: D("2027-02-24T00:00:00Z"),
  checkOut: D("2027-02-25T00:00:00Z"),
  notifications: { paidAt: D("2027-01-01T10:01:00Z"), confirmedAt: D("2027-01-01T10:01:05Z") },
  ...over,
});
const pay = (over = {}) => ({ amount: 351000, status: "paid", paymentId: "pay_1", ...over });
const keys = (steps) => steps.map((s) => `${s.key}:${s.state}`);
const step = (steps, key) => steps.find((s) => s.key === key);

test("an instant stay ahead: paid, confirmed, then check-in and check-out to come", () => {
  const t = bookingTimeline(base(), pay(), NOW);
  assert.deepEqual(keys(t), ["paid:done", "confirmed:done", "checkin:next", "checkout:next"]);
  assert.equal(step(t, "paid").at.toISOString(), "2027-01-01T10:01:00.000Z");
  assert.equal(step(t, "checkin").at.toISOString(), "2027-02-24T00:00:00.000Z");
});

test("a stay already over: check-in and check-out done", () => {
  const t = bookingTimeline(base({ checkIn: D("2027-01-05T00:00:00Z"), checkOut: D("2027-01-07T00:00:00Z") }), pay(), NOW);
  assert.deepEqual(keys(t), ["paid:done", "confirmed:done", "checkin:done", "checkout:done"]);
});

test("a request waiting for the host: the reply is the current step, with its deadline", () => {
  const deadline = D("2027-01-11T10:00:00Z");
  const t = bookingTimeline(base({ status: "pending", requestExpiresAt: deadline, notifications: { paidAt: D("2027-01-10T05:00:00Z") } }), pay(), NOW);
  assert.deepEqual(keys(t), ["requested:done", "host_reply:current", "confirmed:next", "checkin:next", "checkout:next"]);
  assert.equal(step(t, "host_reply").at.getTime(), deadline.getTime());
});

test("money taken but the booking is being checked: never claims confirmed", () => {
  const t = bookingTimeline(base({ status: "pending", needsAttention: "inventory_conflict", notifications: { paidAt: D("2027-01-10T05:00:00Z") } }), pay(), NOW);
  assert.deepEqual(keys(t), ["paid:done", "checking:current", "confirmed:next"]);
});

test("an unpaid hold: payment is the current step", () => {
  const t = bookingTimeline(base({ status: "pending", paymentStatus: "unpaid", notifications: {} }), null, NOW);
  assert.deepEqual(keys(t), ["paid:current", "confirmed:next", "checkin:next", "checkout:next"]);
});

test("guest cancels, refund completed: closed by the guest, refund started and completed with amount and id", () => {
  const closedAt = D("2027-01-05T08:00:00Z");
  const b = base({ status: "cancelled", paymentStatus: "refunded", closedReason: "guest_cancelled", closedAt, refundDecision: "full" });
  const p = pay({ status: "refunded", refundId: "rfnd_1", refundedAt: D("2027-01-05T08:00:01Z"), refundDue: { status: "processed", amountPaise: 351000, owedAt: closedAt, processedAt: D("2027-01-05T08:00:02Z") } });
  const t = bookingTimeline(b, p, NOW);
  assert.deepEqual(keys(t), ["paid:done", "confirmed:done", "closed:done", "refund_started:done", "refund_completed:done"]);
  assert.equal(step(t, "closed").by, "guest");
  assert.equal(step(t, "closed").reason, "guest_cancelled");
  assert.equal(step(t, "refund_completed").amount, 3510);
  assert.equal(step(t, "refund_completed").refundId, "rfnd_1");
});

test("refund on its way to the bank: started done, completion current", () => {
  const b = base({ status: "cancelled", closedReason: "host_cancelled", closedAt: D("2027-01-05T08:00:00Z"), hostCancelReason: "dates_unavailable", refundDecision: "full" });
  const p = pay({ status: "refunded", refundId: "rfnd_2", refundedAt: D("2027-01-05T08:00:01Z"), refundDue: { status: "pending", amountPaise: 351000 } });
  const t = bookingTimeline(b, p, NOW);
  assert.deepEqual(keys(t), ["paid:done", "confirmed:done", "closed:done", "refund_started:done", "refund_completed:current"]);
  assert.equal(step(t, "closed").by, "host");
  assert.equal(step(t, "closed").hostReason, "dates_unavailable");
});

test("a refund the gateway refused: a problem step, never 'refunded'", () => {
  const b = base({ status: "cancelled", closedReason: "guest_cancelled", closedAt: D("2027-01-05T08:00:00Z"), refundDecision: "full" });
  const p = pay({ refundDue: { status: "owed", amountPaise: 351000, owedAt: D("2027-01-05T08:00:00Z") } });
  const t = bookingTimeline(b, p, NOW);
  assert.deepEqual(keys(t), ["paid:done", "confirmed:done", "closed:done", "refund_delayed:problem"]);
  assert.equal(step(t, "refund_delayed").amount, 3510);
});

test("cancelled inside the policy window: no refund is a done step", () => {
  const b = base({ status: "cancelled", closedReason: "guest_cancelled", closedAt: D("2027-01-05T08:00:00Z"), refundDecision: "none" });
  const t = bookingTimeline(b, pay(), NOW);
  assert.deepEqual(keys(t), ["paid:done", "confirmed:done", "closed:done", "no_refund:done"]);
});

test("a declined request: closed by the host, never shown as confirmed", () => {
  const b = base({ status: "rejected", requestExpiresAt: D("2027-01-06T00:00:00Z"), closedReason: "host_declined", closedAt: D("2027-01-05T09:00:00Z"), refundDecision: "full", notifications: { paidAt: D("2027-01-05T08:00:00Z") } });
  const p = pay({ status: "refunded", refundedAt: D("2027-01-05T09:00:01Z"), refundDue: { status: "processed", amountPaise: 351000, processedAt: D("2027-01-05T09:00:02Z") } });
  const t = bookingTimeline(b, p, NOW);
  assert.deepEqual(keys(t), ["requested:done", "closed:done", "refund_started:done", "refund_completed:done"]);
  assert.equal(step(t, "closed").by, "host");
});

test("a refund our team settled by hand", () => {
  const b = base({ status: "cancelled", closedReason: "admin_cancelled", closedAt: D("2027-01-05T08:00:00Z"), refundDecision: "full" });
  const p = pay({ status: "refunded", refundDue: { status: "dismissed", amountPaise: 351000, processedAt: D("2027-01-06T08:00:00Z") } });
  const t = bookingTimeline(b, p, NOW);
  assert.deepEqual(keys(t), ["paid:done", "confirmed:done", "closed:done", "refund_settled:done"]);
  assert.equal(step(t, "closed").by, "majestic");
});

test("payment not loaded (an id only): no refund steps invented; a refunded booking still says so", () => {
  const b = base({ status: "cancelled", paymentStatus: "refunded", refundAmount: 3510, closedReason: "guest_cancelled", closedAt: D("2027-01-05T08:00:00Z"), refundDecision: "full", payment: "6b14db83ae822f558b56b0e6" });
  const t = bookingTimeline(b, "6b14db83ae822f558b56b0e6", NOW);
  assert.deepEqual(keys(t), ["paid:done", "confirmed:done", "closed:done", "refund_completed:done"]);
  assert.equal(step(t, "refund_completed").amount, 3510);
  const unknown = bookingTimeline({ ...b, paymentStatus: "paid", refundAmount: undefined }, null, NOW);
  assert.deepEqual(keys(unknown), ["paid:done", "confirmed:done", "closed:done"]);
});
