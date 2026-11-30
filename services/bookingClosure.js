// Closing a booking (owner rules 2026-11-30): ONE conditional status change
// decides the outcome — only the state the decision was made on may be left,
// so two closers (the host accepting while the guest withdraws, a decline
// racing the request's expiry) can never both win — and records, in the same
// write, whether a full refund is due. Then the refund is recorded on the
// captured payment and settled (services/refunds.js) and the nights are
// released. A refund that cannot be completed right now no longer keeps a
// booking open: it stays owed, retried and visible until done. If the process
// stops in between, reconcile() (booking maintenance) finishes the steps.
const Booking = require("../models/Booking");
const BookingNight = require("../models/BookingNight");
const Payment = require("../models/Payment");
const inventory = require("./inventory");
const refunds = require("./refunds");
const attention = require("./attention");

const TERMINAL = ["rejected", "cancelled"];

// The captured money to give back for a booking: its own payment, or (a
// booking queued for review before it was marked paid) its captured pay-in.
async function capturedPayment(booking) {
  const ownId = booking.payment && (booking.payment._id || booking.payment);
  if (ownId) {
    const own = await Payment.findById(ownId);
    if (own && own.status === "paid" && own.paymentId) return own;
  }
  return Payment.findOne({ bookingId: booking._id, paymentType: "pay-in", status: "paid", paymentId: { $ne: null }, refundDue: { $exists: false } }).sort({ paidAt: -1 });
}

// Records the refund a closed booking is owed (once) and tries to send it.
// Returns { refund, paymentRowId, unclear }: unclear = a refund is due but no
// captured payment is there to refund (ops are told; the guest is told a person is checking).
async function oweAndSettle(booking, closedReason, now) {
  const payment = await capturedPayment(booking);
  if (!payment) {
    const due = await Payment.findOne({ bookingId: booking._id, "refundDue.status": { $exists: true } }).lean();
    if (due) return { refund: refunds.view(due), paymentRowId: due._id };
    await attention.refundFailed({ bookingId: booking._id, paymentId: null, amountPaise: Math.round(Number(booking.price || 0) * 100), reason: closedReason, gateway: "a full refund is due but no captured payment was found for this booking", retryAt: null });
    return { refund: null, paymentRowId: null, unclear: true };
  }
  await refunds.owe(payment._id, { reason: closedReason, now });
  return { refund: await refunds.settle(payment._id), paymentRowId: payment._id };
}

// booking: the document the decision was made on. Returns
//   { ok: true, booking, refund, paymentRowId, refundUnclear } or { ok: false } (it changed meanwhile).
// label: the action's name in the review queue's record (e.g. "admin-cancel").
async function closeBooking({ booking, nextStatus, closedReason, refund, by = "system", label, now = new Date(), filter = {} }) {
  const set = { status: nextStatus, closedReason, closedAt: now, holdExpiresAt: null, updatedAt: now, refundDecision: refund ? "full" : "none" };
  if (booking.needsAttention) {
    set.needsAttention = null;
    set.attentionResolvedAt = now;
    set.attentionResolution = `${label || closedReason} by ${by}`;
  }
  const updated = await Booking.findOneAndUpdate(
    // exactly the state the decision was made on, review flag included
    { _id: booking._id, status: booking.status, paymentStatus: booking.paymentStatus, needsAttention: booking.needsAttention || null, ...filter },
    { $set: set },
    { new: true },
  );
  if (!updated) return { ok: false };
  // the money first: once recorded, nothing can lose it
  const money = refund ? await oweAndSettle(booking, closedReason, now) : { refund: null, paymentRowId: null };
  await inventory.releaseNights(updated._id);
  return { ok: true, booking: updated, refund: money.refund, paymentRowId: money.paymentRowId, refundUnclear: !!money.unclear };
}

// Booking maintenance: closes that stopped half-way (a crash between the
// steps above) are finished; nights still held by a closed booking are
// released; a decided refund that was never recorded is recorded and sent.
async function reconcile({ now = new Date(), limit = 25 } = {}) {
  const rows = await Booking.find({ status: { $in: TERMINAL }, closedAt: { $gte: new Date(now.getTime() - 7 * 24 * 3600_000), $lte: new Date(now.getTime() - 5 * 60_000) } })
    .sort({ closedAt: 1 })
    .limit(200)
    .select("_id status paymentStatus payment price closedReason refundDecision")
    .lean();
  const out = { released: 0, owed: 0 };
  for (const b of rows) {
    if (out.released + out.owed >= limit) break;
    try {
      if (await BookingNight.exists({ bookingId: b._id })) {
        await inventory.releaseNights(b._id);
        out.released += 1;
      }
      if (b.refundDecision === "full" && b.paymentStatus === "paid") {
        const payment = await capturedPayment(b);
        if (payment && !payment.refundDue) {
          await refunds.owe(payment._id, { reason: b.closedReason || "closed", now });
          await refunds.settle(payment._id, { now });
          out.owed += 1;
        }
      }
    } catch (err) {
      console.error("[closure] reconcile failed", String(b._id), err.message);
    }
  }
  return out;
}

// The guest-facing shape of a refund in API answers (rupees, no internals).
function publicRefund(view) {
  if (!view) return null;
  return { status: view.status, amount: (Number(view.amountPaise) || 0) / 100, refundId: view.refundId || null };
}

// A payment that could not go to a live booking (services/payments.js
// lateCapture): refund it now and tell the guest what happened, once.
async function settleLateCapture({ paymentRowId, lateCapture: kind }) {
  const refund = await refunds.settle(paymentRowId);
  const payment = await Payment.findById(paymentRowId).lean();
  const booking = payment && (await Booking.findById(payment.bookingId).populate("userId hostId propertyId payment"));
  if (booking && booking.userId) {
    try {
      await require("./bookingNotifications").notifyLateCapture(booking, { refund, kind, amountPaise: payment.amount, paymentId: payment.paymentId });
      if (refund) await refunds.noteTold(paymentRowId, refund.status);
    } catch (err) {
      console.error("[late-capture] notifications failed", String(paymentRowId), err.message);
    }
  }
  return refund;
}

module.exports = { closeBooking, capturedPayment, publicRefund, settleLateCapture, reconcile, TERMINAL };
