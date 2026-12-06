// A guest booking as a timeline of steps (docs/superpowers/specs/2026-12-06-trip-timeline-design.md):
// [{ key, state: "done" | "current" | "next" | "problem", at, ...facts }].
// Built only from what the booking and its payment record; a step that did not
// happen is never shown as done. Labels live in the clients.
const refunds = require("./refunds");

// who closed it, from closedReason (services/bookingClosure.js)
const CLOSED_BY = {
  guest_cancelled: "guest",
  request_withdrawn: "guest",
  hold_cancelled: "guest",
  host_cancelled: "host",
  host_declined: "host",
  host_unblocked: "host",
  admin_cancelled: "majestic",
  request_expired: "system",
  hold_expired: "system",
};
// closes that can only happen to a stay that had been confirmed
const AFTER_CONFIRMED = ["guest_cancelled", "host_cancelled", "admin_cancelled"];

const dateOrNull = (v) => (v ? new Date(v) : null);
const isLoadedPayment = (p) => !!p && typeof p === "object" && typeof p.toHexString !== "function" && (p.amount !== undefined || p.status !== undefined);

function refundSteps(b, payment) {
  const view = isLoadedPayment(payment) ? refunds.view(payment) : null;
  if (view) {
    const amount = (Number(view.amountPaise) || 0) / 100;
    const refundId = view.refundId || null;
    const words = { speed: view.speed || null, method: view.method || null, ...refunds.etaFor(view.speed, view.method) };
    if (view.status === "owed") return [{ key: "refund_delayed", state: "problem", at: dateOrNull(view.owedAt), amount }];
    if (view.status === "dismissed") return [{ key: "refund_settled", state: "done", at: dateOrNull(view.processedAt), amount }];
    const started = { key: "refund_started", state: "done", at: dateOrNull(payment.refundedAt), amount, refundId, ...words };
    if (view.status === "pending") return [started, { key: "refund_completed", state: "current", at: null, amount, refundId, ...words }];
    if (view.status === "processed") return [started, { key: "refund_completed", state: "done", at: dateOrNull(view.processedAt), amount, refundId, ...words }];
  }
  if (b.paymentStatus === "refunded") {
    return [{ key: "refund_completed", state: "done", at: null, amount: b.refundAmount != null ? Number(b.refundAmount) : null, refundId: null }];
  }
  if (b.refundDecision === "none") return [{ key: "no_refund", state: "done", at: dateOrNull(b.closedAt) }];
  return []; // the money side is not known here: say nothing rather than guess
}

function bookingTimeline(b, payment, now = new Date()) {
  if (!b) return [];
  const n = b.notifications || {};
  const closed = b.status === "cancelled" || b.status === "rejected";
  const paid = ["paid", "refunded"].includes(b.paymentStatus) || !!b.needsAttention || (isLoadedPayment(payment) && ["paid", "refunded"].includes(payment.status));
  const isRequest = !!b.requestExpiresAt;
  const paidAt = dateOrNull(n.paidAt) || (paid ? dateOrNull(b.createdAt) : null);
  const steps = [];

  if (isRequest && paid) steps.push({ key: "requested", state: "done", at: paidAt });
  else steps.push({ key: "paid", state: paid ? "done" : closed ? "next" : "current", at: paidAt });

  const stay = () => [
    { key: "checkin", state: now >= new Date(b.checkIn) ? "done" : "next", at: dateOrNull(b.checkIn) },
    { key: "checkout", state: now >= new Date(b.checkOut) ? "done" : "next", at: dateOrNull(b.checkOut) },
  ];

  if (!closed) {
    if (b.needsAttention) return [...steps, { key: "checking", state: "current", at: paidAt }, { key: "confirmed", state: "next", at: null }];
    if (b.status === "confirmed") return [...steps, { key: "confirmed", state: "done", at: dateOrNull(n.confirmedAt) || paidAt }, ...stay()];
    if (isRequest && paid) steps.push({ key: "host_reply", state: "current", at: dateOrNull(b.requestExpiresAt) });
    return [...steps, { key: "confirmed", state: "next", at: null }, ...stay()];
  }

  const wasConfirmed = !!n.confirmedAt || (paid && AFTER_CONFIRMED.includes(b.closedReason));
  if (wasConfirmed) steps.push({ key: "confirmed", state: "done", at: dateOrNull(n.confirmedAt) || paidAt });
  steps.push({
    key: "closed",
    state: "done",
    at: dateOrNull(b.closedAt),
    status: b.status,
    reason: b.closedReason || null,
    by: CLOSED_BY[b.closedReason] || null,
    hostReason: b.hostCancelReason || null,
  });
  if (paid) steps.push(...refundSteps(b, payment));
  return steps;
}

module.exports = { bookingTimeline };
