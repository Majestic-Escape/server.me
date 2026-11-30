// The published cancellation policy as code (services/cancellationPolicy.js):
// exact refund cutoffs, the check-in moment they count back from, and the
// response deadline of a booking request. Pure functions: no server needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const policy = require("../../services/cancellationPolicy");

const H = 3_600_000;
const stay = (over = {}) => ({ checkIn: new Date("2026-12-10T00:00:00.000Z"), cancellationPolicy: "flexible", ...over });

test("check-in moment = the stay's first night at the listing's check-in hour, India time", () => {
  assert.equal(policy.checkInMoment(stay(), { checkinTime: "14" }).toISOString(), "2026-12-10T08:30:00.000Z");
  assert.equal(policy.checkInMoment(stay(), { checkinTime: "12" }).toISOString(), "2026-12-10T06:30:00.000Z", "noon");
  assert.equal(policy.checkInMoment(stay(), {}).toISOString(), "2026-12-10T05:30:00.000Z", "no hour on the listing: 11 a.m., as the cancel screen assumed");
  assert.equal(policy.checkInMoment(stay(), { checkinTime: "3 pm" }).toISOString(), "2026-12-10T05:30:00.000Z", "unreadable hour: the default, never NaN");
  assert.equal(policy.checkInMoment(stay(), { checkinTime: "14:30" }).toISOString(), "2026-12-10T08:30:00.000Z", "minutes ignored like the cancel screen");
  // what the guest booked under wins over the host's later edit
  assert.equal(policy.checkInMoment(stay({ listingSnapshot: { checkinTime: "15" } }), { checkinTime: "11" }).toISOString(), "2026-12-10T09:30:00.000Z");
  // a legacy instant (18:30Z host-style) still maps to its UTC night
  assert.equal(policy.checkInMoment(stay({ checkIn: new Date("2026-12-10T18:30:00.000Z") }), { checkinTime: "14" }).toISOString(), "2026-12-10T08:30:00.000Z");
  assert.equal(policy.checkInMoment(stay({ checkIn: "not a date" }), {}), null);
});

test("refund cutoffs: flexible 24 h, moderate 7 days, strict never — exact to the millisecond", () => {
  const listing = { checkinTime: "14" };
  const ci = Date.parse("2026-12-10T08:30:00.000Z");
  const flex = stay();
  assert.equal(policy.refundDeadline(flex, listing).getTime(), ci - 24 * H);
  assert.equal(policy.isRefundable(flex, listing, new Date(ci - 24 * H)), true, "exactly 24 h before: refund");
  assert.equal(policy.isRefundable(flex, listing, new Date(ci - 24 * H + 1)), false, "1 ms later: no refund");
  assert.equal(policy.isRefundable(flex, listing, new Date(ci - 100 * H)), true, "the old 100 h rule no longer applies");
  const mod = stay({ cancellationPolicy: "moderate" });
  assert.equal(policy.refundDeadline(mod, listing).getTime(), ci - 7 * 24 * H);
  assert.equal(policy.isRefundable(mod, listing, new Date(ci - 7 * 24 * H)), true, "exactly 7 days before: refund");
  assert.equal(policy.isRefundable(mod, listing, new Date(ci - 7 * 24 * H + 1)), false);
  assert.equal(policy.isRefundable(mod, listing, new Date(ci - 6 * 24 * H)), false, "the old 5-day rule no longer applies");
  const strict = stay({ cancellationPolicy: "strict" });
  assert.equal(policy.refundDeadline(strict, listing), null);
  assert.equal(policy.isRefundable(strict, listing, new Date(ci - 365 * 24 * H)), false);
  assert.equal(policy.isRefundable(stay({ cancellationPolicy: undefined }), listing, new Date(0)), false, "unknown policy: no automatic refund");
});

test("a request answers within 24 h of payment, never after check-in, never in under 1 h", () => {
  const listing = { checkinTime: "14" };
  const paid = new Date("2026-12-01T10:00:00.000Z");
  assert.equal(policy.requestDeadline(stay(), listing, paid).toISOString(), "2026-12-02T10:00:00.000Z");
  const soon = new Date("2026-12-10T02:00:00.000Z"); // check-in 08:30Z the same day
  assert.equal(policy.requestDeadline(stay(), listing, soon).toISOString(), "2026-12-10T08:30:00.000Z", "capped at check-in");
  const late = new Date("2026-12-10T08:00:00.000Z");
  assert.equal(policy.requestDeadline(stay(), listing, late).toISOString(), "2026-12-10T09:00:00.000Z", "at least 1 h to answer");
  // reminder: 12 h before the deadline, or half-way through a shorter window
  assert.equal(policy.requestReminderAt(paid, new Date("2026-12-02T10:00:00.000Z")).toISOString(), "2026-12-01T22:00:00.000Z");
  assert.equal(policy.requestReminderAt(soon, new Date("2026-12-10T08:30:00.000Z")).toISOString(), "2026-12-10T05:15:00.000Z");
});
