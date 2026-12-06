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
const { zeroQuote } = require("./pricing");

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
// A host who cancels a confirmed stay keeps its nights closed (Airbnb's rule:
// no cancelling to resell the dates): a host calendar block takes the nights
// over in place, so they are never bookable in between. Only an admin can
// reopen it (controllers/bookingLifecycleController.js unblockDates). Safe to
// run again: the booking carries blockNights, so if this stops part-way the
// nights stay with the cancelled stay (still closed) and reconcile() finishes
// it into the same block, never a second one.
async function keepNightsBlocked(closed, now) {
  const nights = inventory.nightsBetween(closed.checkIn, closed.checkOut);
  let block = await Booking.findOne({ blockFor: closed._id, action: "host" });
  if (!block) {
    const quote = zeroQuote(nights.length);
    block = await Booking.create({
      userId: closed.hostId, hostId: closed.hostId, propertyId: closed.propertyId, source: "local", action: "host",
      checkIn: closed.checkIn, checkOut: closed.checkOut, nights: nights.length, guests: 1, adults: 1, children: 0, infants: 0,
      price: 0, subTotal: 0, currency: "INR", cancellationPolicy: closed.cancellationPolicy, status: "confirmed", paymentStatus: "paid",
      quote: { basePrice: quote.basePrice, nights: quote.nights, subTotalPaise: quote.subTotalPaise, serviceFeePaise: quote.serviceFeePaise, gstPaise: quote.gstPaise, totalPaise: quote.totalPaise, currency: "INR" },
      holdExpiresAt: null, blockFor: closed._id, createdAt: now, updatedAt: now,
    });
  }
  await inventory.transferNights(closed._id, block._id, "block");
  // a stay made before the night ledger existed (or one whose rows were lost) holds no rows to hand over:
  // the block takes every night that is still free, so search, check-dates and checkout all see them closed
  await inventory.ensureNightsBestEffort({ propertyId: closed.propertyId, nights, bookingId: block._id, kind: "block" });
  return block;
}

async function closeBooking({ booking, nextStatus, closedReason, refund, by = "system", label, now = new Date(), filter = {}, extra = {}, blockForHost = false }) {
  const set = { ...extra, ...(blockForHost ? { blockNights: true } : {}), status: nextStatus, closedReason, closedAt: now, holdExpiresAt: null, updatedAt: now, refundDecision: refund ? "full" : "none" };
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
  // The decision (refundDecision included) is recorded. The steps below finish
  // it; one that fails is finished by reconcile() (booking maintenance), so the
  // caller always gets the decision, never an error for a half-done close.
  let settled = true;
  try {
    if (blockForHost) await keepNightsBlocked(updated, now);
    else await inventory.releaseNights(updated._id);
  } catch (err) {
    settled = false;
    console.error(blockForHost ? "[closure] host-cancel block not finished yet (nights stay closed)" : "[closure] nights not released yet", String(updated._id), err.message);
  }
  let money = { refund: null, paymentRowId: null };
  if (refund) {
    try {
      money = await oweAndSettle(booking, closedReason, now);
    } catch (err) {
      settled = false;
      money = { refund: null, paymentRowId: null, unclear: true };
      console.error("[closure] refund not recorded yet", String(updated._id), err.message);
    }
  }
  if (settled) await Booking.updateOne({ _id: updated._id }, { $set: { closeSettledAt: now } }).catch((err) => console.error("[closure] settled mark failed", err.message));
  return { ok: true, booking: updated, refund: money.refund, paymentRowId: money.paymentRowId, refundUnclear: !!money.unclear };
}

// Booking maintenance: closes whose later steps never finished (a crash, a
// failed write), whatever their age: the nights still held are released and
// a decided refund that was never recorded is recorded and sent. Only closes
// made by this code carry refundDecision; closeSettledAt marks them done.
// A booking under review (captured, never marked paid) is refunded too: the
// money is found from its captured payment, not from paymentStatus.
async function reconcile({ now = new Date(), limit = 25, stopAt = Infinity } = {}) {
  const rows = await Booking.find({ status: { $in: TERMINAL }, refundDecision: { $in: ["full", "none"] }, closeSettledAt: null, closedAt: { $lte: new Date(now.getTime() - 5 * 60_000) } })
    .sort({ closedAt: 1 })
    .limit(limit)
    .select("_id status paymentStatus payment price closedReason refundDecision blockNights checkIn checkOut hostId propertyId cancellationPolicy")
    .lean();
  const out = { released: 0, owed: 0, settled: 0 };
  for (const b of rows) {
    if (Date.now() > stopAt) break;
    try {
      if (b.blockNights) await keepNightsBlocked(b, now); // a host cancellation: the nights stay closed
      else if (await BookingNight.exists({ bookingId: b._id })) {
        await inventory.releaseNights(b._id);
        out.released += 1;
      }
      if (b.refundDecision === "full") {
        const payment = await capturedPayment(b);
        if (payment && !payment.refundDue) {
          await refunds.owe(payment._id, { reason: b.closedReason || "closed", now });
          await refunds.settle(payment._id, { now });
          out.owed += 1;
        }
      }
      await Booking.updateOne({ _id: b._id, closeSettledAt: null }, { $set: { closeSettledAt: now } });
      out.settled += 1;
    } catch (err) {
      console.error("[closure] reconcile failed", String(b._id), err.message);
    }
  }
  return out;
}

// Closing mails that did not all go out (the mail provider was down) are sent
// again on later runs for 3 days. deliver() records each delivered recipient
// per flow, so nobody is mailed twice; the guest is told the refund as it
// stands now. notifications.closedAt marks a close whose mails all went out.
const CLOSURE_NOTIFIER = {
  guest_cancelled: "notifyUserTerminated",
  request_withdrawn: "notifyUserTerminated",
  host_declined: "notifyHostRejected",
  host_cancelled: "notifyHostTerminated",
  admin_cancelled: "notifyAdminCancelled",
  request_expired: "notifyRequestExpired",
};
async function retryClosureMails({ now = new Date(), limit = 10, stopAt = Infinity } = {}) {
  const notify = require("./bookingNotifications");
  const rows = await Booking.find({
    status: { $in: TERMINAL },
    closedReason: { $in: Object.keys(CLOSURE_NOTIFIER) },
    closedAt: { $gte: new Date(now.getTime() - 3 * 24 * 3600_000), $lte: new Date(now.getTime() - 10 * 60_000) },
    "notifications.closedAt": null,
  })
    .sort({ closedAt: 1 })
    .limit(limit)
    .select("_id")
    .lean();
  let sent = 0;
  for (const { _id } of rows) {
    if (Date.now() > stopAt) break;
    const booking = await Booking.findById(_id).populate("userId hostId propertyId payment");
    if (!booking || !booking.userId || !booking.hostId) continue;
    const due = await Payment.findOne({ bookingId: booking._id, "refundDue.status": { $exists: true } }).sort({ "refundDue.owedAt": -1 }).lean();
    const refund = due ? refunds.view(due) : null;
    const paid = !!due || ["paid", "refunded"].includes(booking.paymentStatus);
    try {
      await notify[CLOSURE_NOTIFIER[booking.closedReason]](booking, { refund, paid, unclear: booking.refundDecision === "full" && !due });
      await Booking.updateOne({ _id }, { $set: { "notifications.closedAt": now } });
      if (due) await refunds.noteTold(due._id, refund.status);
      sent += 1;
    } catch (err) {
      console.error("[closure] closing mails still not delivered", String(_id), err.message);
    }
  }
  return { sent };
}

// The guest-facing shape of a refund in API answers (rupees, no internals).
function publicRefund(view) {
  if (!view) return null;
  // speed / method / where / eta: when and where the money lands, in the words the guest is shown (services/refunds.js etaFor)
  return { status: view.status, amount: (Number(view.amountPaise) || 0) / 100, refundId: view.refundId || null, speed: view.speed || null, method: view.method || null, ...refunds.etaFor(view.speed, view.method) };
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

module.exports = { closeBooking, capturedPayment, publicRefund, settleLateCapture, reconcile, retryClosureMails, TERMINAL };
