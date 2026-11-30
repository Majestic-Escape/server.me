// Payment / order / refund state machine. Every transition is a conditional
// update whose filter names the state we expect to leave, so two callers
// (double click, callback + webhook, retry, two tabs) can never both apply
// the same transition; the loser simply observes the state the winner left.
//
//   Payment:  created ──▶ paid ──▶ refunded        (refunds: services/refunds.js)
//                 └──▶ failed (retired; a late capture on it is recorded and refunded)
//   Booking:  paymentStatus unpaid ──▶ paid ──▶ refunded
//
// Amounts are integer paise end to end (services/pricing.js).
const crypto = require("crypto");
const Booking = require("../models/Booking");
const Payment = require("../models/Payment");
const ListingProperty = require("../models/ListingProperty");
const { getRazorpay } = require("./razorpayClient");
const { quoteStay } = require("./pricing");
const inventory = require("./inventory");
const attention = require("./attention");
const cancellationPolicy = require("./cancellationPolicy");
const refunds = require("./refunds");

class PaymentError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const ACCEPTED_RAZORPAY_STATUSES = new Set(["captured", "authorized"]);
// SyncGuard: shown when a connected OTA calendar could not be re-verified at
// the moment of booking/payment (services/calendarSync/prebook.js).
const UNVERIFIED_MESSAGE =
  "We couldn't confirm these dates with this stay's other booking sites just now. To protect you from a double booking, please try again in a few minutes.";
const BEYOND_HORIZON_MESSAGE =
  "These dates are too far ahead to be checked against this stay's other booking sites. Please choose dates within the next two years.";
// The guest-facing answer for a failed commitment check (calendarSync.ensureVerified).
function commitmentRefusal(verified) {
  if (verified.code === "BEYOND_SYNC_HORIZON") return { code: "BEYOND_SYNC_HORIZON", message: BEYOND_HORIZON_MESSAGE };
  return { code: "AVAILABILITY_UNVERIFIED", message: UNVERIFIED_MESSAGE };
}
const PLACEHOLDER_PREFIX = "pending_";
const PLACEHOLDER_STALE_MS = 2 * 60_000;

function orderShape(payment) {
  return {
    id: payment.orderId,
    entity: "order",
    amount: payment.amount,
    currency: payment.currency,
    receipt: `bk_${payment.bookingId}`,
    status: "created",
  };
}

function quoteShape(q) {
  return {
    nights: q.nights,
    basePrice: q.basePrice,
    subTotal: q.subTotal,
    serviceFee: q.serviceFee,
    gst: q.gst,
    total: q.total,
    totalPaise: q.totalPaise,
    currency: q.currency,
  };
}

// Fresh, server-side quote for a booking's dates against the live listing.
async function freshQuoteForBooking(booking) {
  const listing = await ListingProperty.findById(booking.propertyId).lean();
  if (!listing) throw new PaymentError(404, "LISTING_NOT_FOUND", "Listing not found");
  // (a moderation ban is never bookable either, whatever the status says)
  if ((listing.status && listing.status !== "active") || listing.ban === true) {
    throw new PaymentError(409, "LISTING_INACTIVE", "This stay is no longer available for booking");
  }
  const nights = inventory.nightsBetween(booking.checkIn, booking.checkOut);
  if (!nights.length) throw new PaymentError(400, "INVALID_DATES", "Booking dates are invalid");
  let quote;
  try {
    quote = quoteStay({ basePrice: listing.basePrice, nights: nights.length });
  } catch (err) {
    throw new PaymentError(409, "PRICING_UNAVAILABLE", "Pricing for this stay is unavailable right now");
  }
  return { listing, nights, quote };
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Creates (or returns the existing open) Razorpay order for a booking.
// The client's `amount` is only ever *checked*; the charged amount is the
// server quote, which must still equal the quote the booking was created
// with — otherwise PRICE_CHANGED and the customer must reconfirm.
async function createOrderForBooking({ booking, user, clientAmount, clientCurrency }) {
  if (booking.action !== "user") {
    throw new PaymentError(409, "BOOKING_NOT_PAYABLE", "This booking cannot be paid");
  }
  if (booking.status !== "pending" || booking.paymentStatus !== "unpaid") {
    throw new PaymentError(409, "BOOKING_NOT_PAYABLE", `Booking is ${booking.status} / ${booking.paymentStatus}`, {
      status: booking.status,
      paymentStatus: booking.paymentStatus,
    });
  }
  if (booking.needsAttention) {
    // Money was already captured for this booking; an admin is deciding.
    throw new PaymentError(409, "BOOKING_NOT_PAYABLE", "This booking is under review. Please contact support.", {
      status: booking.status,
      paymentStatus: booking.paymentStatus,
      needsAttention: booking.needsAttention,
    });
  }
  if (clientCurrency && clientCurrency !== "INR") {
    throw new PaymentError(400, "UNSUPPORTED_CURRENCY", "Only INR is supported");
  }
  const { nights, quote } = await freshQuoteForBooking(booking);
  // SyncGuard (docs/syncguard.md §7): before money moves, re-verify the
  // listing's connected OTA calendars. An OTA booking found now claims its
  // nights first, so secureHold below refuses; a calendar that cannot be
  // verified refuses the payment outright.
  const verified = await require("./calendarSync/prebook").ensureVerified(booking.propertyId, { context: "create_order", checkOut: booking.checkOut });
  if (!verified.ok) {
    const r = commitmentRefusal(verified);
    throw new PaymentError(409, r.code, r.message, { channels: verified.channels });
  }
  // The nights must be ours before money changes hands: extend the hold, or
  // take the nights again if the hold expired (or predates the index) and
  // they are still free.
  const held = await inventory.secureHold({ propertyId: booking.propertyId, bookingId: booking._id, nights });
  if (!held.ok) {
    throw new PaymentError(409, "DATES_UNAVAILABLE", "Sorry, someone has already booked these dates");
  }
  await Booking.updateOne({ _id: booking._id }, { $set: { holdExpiresAt: inventory.holdExpiry() } });

  if (!booking.quote || booking.quote.totalPaise !== quote.totalPaise) {
    // The listing changed since the customer saw the price. Never charge the
    // old or the new figure silently: hand back the fresh quote to reconfirm.
    throw new PaymentError(409, "PRICE_CHANGED", "The price for this stay has changed. Please review and confirm again.", {
      quote: quoteShape(quote),
      confirmedTotalPaise: booking.quote ? booking.quote.totalPaise : null,
    });
  }
  if (clientAmount !== undefined && clientAmount !== null && Number(clientAmount) !== quote.totalPaise) {
    throw new PaymentError(409, "AMOUNT_MISMATCH", "Payable amount does not match the server quote", {
      quote: quoteShape(quote),
      expectedAmount: quote.totalPaise,
    });
  }

  // One open order per booking. Reuse it on retry.
  const existing = await Payment.findOne({ bookingId: booking._id, status: "created" });
  if (existing && !existing.orderId.startsWith(PLACEHOLDER_PREFIX)) {
    if (existing.amount === quote.totalPaise) {
      return { order: orderShape(existing), quote: quoteShape(quote), reused: true };
    }
    // Stale open order for a different amount (cannot happen while the price
    // is locked, but never let it be paid): retire it before creating another.
    await Payment.updateOne({ _id: existing._id, status: "created" }, { $set: { status: "failed" } });
  }

  // Take the per-booking lock (partial unique index on status: created)
  // *before* calling Razorpay so a concurrent request cannot create a second
  // Razorpay order.
  const placeholder = new Payment({
    orderId: `${PLACEHOLDER_PREFIX}${crypto.randomUUID()}`,
    amount: quote.totalPaise,
    currency: "INR",
    bookingId: booking._id,
    propertyId: booking.propertyId,
    customerDetails: {
      name: `${user.firstName || ""} ${user.lastName || ""}`.trim(),
      email: user.email,
      contact: user.phoneNumber,
    },
    status: "created",
  });
  try {
    await placeholder.save();
  } catch (err) {
    if (!inventory.isDuplicateKeyError(err)) throw err;
    // Someone else holds the lock: wait for their real order id.
    for (let i = 0; i < 10; i++) {
      await sleep(300);
      const winner = await Payment.findOne({ bookingId: booking._id, status: "created" });
      if (!winner) break; // their attempt failed and was cleaned up → retry below
      if (!winner.orderId.startsWith(PLACEHOLDER_PREFIX)) {
        return { order: orderShape(winner), quote: quoteShape(quote), reused: true };
      }
      if (Date.now() - winner.createdAt.getTime() > PLACEHOLDER_STALE_MS) {
        // Crashed mid-creation: the placeholder never got its order id.
        await Payment.deleteOne({ _id: winner._id, orderId: winner.orderId });
        break;
      }
    }
    throw new PaymentError(409, "ORDER_IN_PROGRESS", "Payment is already being set up. Please retry.");
  }

  let order;
  try {
    order = await getRazorpay().orders.create({
      amount: quote.totalPaise,
      currency: "INR",
      receipt: `bk_${booking._id}`,
      notes: { bookingId: String(booking._id), propertyId: String(booking.propertyId) },
    });
  } catch (err) {
    await Payment.deleteOne({ _id: placeholder._id });
    const said = String((err && err.error && err.error.description) || (err && err.message) || err);
    console.error("[payments] Razorpay refused the order", { bookingId: String(booking._id), amountPaise: quote.totalPaise, error: said });
    if (/exceeds maximum amount/i.test(said)) {
      // Over Razorpay's per-payment cap: this hold can never be paid, so its nights go back
      // now (not when the hold runs out) and the guest can try fewer nights straight away;
      // the team gets the lead to arrange it another way.
      await require("./bookingClosure")
        .closeBooking({ booking, nextStatus: "cancelled", closedReason: "hold_cancelled", refund: false, label: "over-payment-limit", filter: { paymentStatus: "unpaid" } })
        .catch((e) => console.error("[payments] over-limit hold not released", String(booking._id), e.message));
      await require("./attention")
        .overPaymentLimit({ booking, user, amountPaise: quote.totalPaise })
        .catch((e) => console.error("[payments] over-limit alert failed", String(booking._id), e.message));
      throw new PaymentError(422, "AMOUNT_OVER_LIMIT", "This stay costs more than can be paid online in one payment. Our team has been told and will contact you.");
    }
    await require("./attention")
      .orderFailed({ booking, amountPaise: quote.totalPaise, error: said })
      .catch((e) => console.error("[payments] order-failed alert failed", String(booking._id), e.message));
    throw new PaymentError(502, "ORDER_FAILED", "Failed to create order");
  }
  if (order.amount !== quote.totalPaise || order.currency !== "INR") {
    await Payment.deleteOne({ _id: placeholder._id });
    throw new PaymentError(502, "ORDER_FAILED", "Payment gateway returned an unexpected order");
  }
  placeholder.orderId = order.id;
  await placeholder.save();
  return { order: orderShape(placeholder), quote: quoteShape(quote), reused: false };
}

function verifySignature({ orderId, paymentId, signature }) {
  if (!orderId || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac("sha256", getRazorpay().key_secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Money that cannot go to a live booking (owner rule 2026-11-30): it landed
// after the booking closed (cancelled or declined while the guest was still
// paying, a webhook arriving late), after the checkout hold lapsed, on an
// order we had retired, or as a second payment. The booking stays closed (a
// lapsed hold closes now), its nights stay free, and the payment is owed back
// in full; the caller settles it and tells the guest
// (services/bookingClosure.js#settleLateCapture). Returns lateCapture:
// "closed" (the booking cannot go ahead) or "extra" (it stands, or still
// waits, on another payment).
const CAPTURE_GRACE_MS = 60_000; // gateway / network latency around the hold's end
const UNFINISHED_AFTER_MS = 60_000; // a payment recorded this long ago with nothing done after it was interrupted
const TERMINAL = ["rejected", "cancelled"];
const holdLapsed = (booking, capturedMs) => !!booking.holdExpiresAt && capturedMs > new Date(booking.holdExpiresAt).getTime() + CAPTURE_GRACE_MS;
const linkedTo = (booking, payment) => !!booking && !!booking.payment && String(booking.payment._id || booking.payment) === String(payment._id);

async function lateCapture({ paymentRow, capturedMs, source }) {
  const now = new Date();
  let booking = await Booking.findById(paymentRow.bookingId);
  // the money is the booking's own (another path gave it to the booking meanwhile): nothing to give back
  if (booking && booking.paymentStatus === "paid" && linkedTo(booking, paymentRow)) {
    return { payment: paymentRow, booking, alreadyProcessed: true, source, lateCapture: null, paymentRowId: paymentRow._id };
  }
  let closed = !!booking && TERMINAL.includes(booking.status);
  if (booking && !closed && booking.paymentStatus !== "paid" && holdLapsed(booking, capturedMs)) {
    const r = await Booking.updateOne(
      { _id: booking._id, status: booking.status, paymentStatus: booking.paymentStatus },
      { $set: { status: "cancelled", closedReason: "hold_expired", closedAt: now, holdExpiresAt: null, updatedAt: now } },
    );
    closed = r.modifiedCount === 1;
    if (!closed) {
      // it changed meanwhile: judge it as it is now
      booking = await Booking.findById(booking._id);
      closed = !!booking && TERMINAL.includes(booking.status);
    }
  }
  if (booking && closed && booking.paymentStatus !== "paid") {
    // the money belongs to this booking (the guest sees it there); it is never marked paid
    await Booking.updateOne({ _id: booking._id, $or: [{ payment: null }, { payment: { $exists: false } }] }, { $set: { payment: paymentRow._id } });
    await inventory.releaseNights(booking._id);
  }
  await refunds.owe(paymentRow._id, { reason: closed ? "late_capture" : "extra_payment", now });
  console.error("[payments] payment cannot go to a live booking; refund owed", { bookingId: String(paymentRow.bookingId), paymentId: paymentRow.paymentId, closed, source });
  return { payment: paymentRow, booking: booking ? await Booking.findById(booking._id) : null, alreadyProcessed: false, source, lateCapture: closed ? "closed" : "extra", paymentRowId: paymentRow._id };
}

// The same Razorpay payment reported again (callback + webhook, redelivery,
// retry): report what was recorded. One exception: a payment recorded as paid
// whose next step never ran (the function was stopped between the two writes)
// is finished now, once it is clearly not still in flight elsewhere.
async function recordedAlready(payment, rp, { capturedMs = Date.now(), source } = {}) {
  if (payment.paymentId !== rp.id || !["paid", "refund initiated", "refunded"].includes(payment.status)) return null;
  const booking = await Booking.findById(payment.bookingId);
  const unfinished =
    payment.status === "paid" &&
    !payment.refundDue &&
    !(booking && (linkedTo(booking, payment) || booking.needsAttention)) &&
    payment.paidAt &&
    Date.now() - new Date(payment.paidAt).getTime() > UNFINISHED_AFTER_MS;
  if (unfinished) {
    console.error("[payments] finishing a payment whose processing was interrupted", { bookingId: String(payment.bookingId), paymentId: payment.paymentId });
    return { ...(await applyToBooking(payment, rp, { orderId: payment.orderId, capturedMs: Math.min(capturedMs, new Date(payment.paidAt).getTime()), source })), repaired: true };
  }
  await attention.retryAlert(booking);
  const due = payment.refundDue && payment.refundDue.reason;
  // (a path still finishing it elsewhere is judged from the booking: closed, or standing on other money)
  const late = due === "late_capture" ? "closed" : due === "extra_payment" ? "extra" : booking && !linkedTo(booking, payment) && TERMINAL.includes(booking.status) ? "closed" : booking && booking.paymentStatus === "paid" && !linkedTo(booking, payment) ? "extra" : null;
  return { payment, booking, alreadyProcessed: true, lateCapture: late, paymentRowId: payment._id };
}

// Records a successful Razorpay payment for an order. Idempotent: the same
// payment applied twice (callback + webhook, retries) is a no-op. capturedAt:
// when Razorpay captured it (the webhook's event time; the callback's is now).
async function applyPaymentSuccess({ orderId, razorpayPayment, paymentMethod, source, capturedAt }) {
  const payment = await Payment.findOne({ orderId });
  if (!payment) throw new PaymentError(404, "ORDER_NOT_FOUND", "Order not found");
  const capturedMs = Math.min(Date.now(), capturedAt instanceof Date && !Number.isNaN(capturedAt.getTime()) ? capturedAt.getTime() : Date.now());
  const rp = razorpayPayment;

  // The same payment reported again is judged before the capture checks: once
  // refunded, Razorpay no longer reports it as captured.
  if (rp && payment.paymentId && payment.paymentId === rp.id && rp.order_id === orderId) {
    const replay = await recordedAlready(payment, rp, { capturedMs, source });
    if (replay) return replay;
  }

  const mismatch =
    !rp ||
    rp.order_id !== orderId ||
    Number(rp.amount) !== payment.amount ||
    (rp.currency || "INR") !== payment.currency ||
    !ACCEPTED_RAZORPAY_STATUSES.has(rp.status);
  if (mismatch) {
    throw new PaymentError(400, "PAYMENT_MISMATCH", "Payment does not match the order", {
      expectedAmount: payment.amount,
      expectedCurrency: payment.currency,
    });
  }

  if (payment.status !== "created") {
    const replay = await recordedAlready(payment, rp, { capturedMs, source });
    if (replay) return replay;
    const method = paymentMethod || rp.method || "unknown";
    if (payment.status === "failed" && !payment.paymentId) {
      // an order we had retired was paid after all: record the money, give it back
      const claimed = await Payment.findOneAndUpdate(
        { _id: payment._id, status: "failed", paymentId: null },
        { $set: { status: "paid", paymentId: rp.id, paymentMethod: method, razorpayStatus: rp.status, paidAt: new Date() } },
        { new: true },
      );
      if (claimed) return lateCapture({ paymentRow: claimed, capturedMs, source });
    } else if (payment.paymentId && payment.paymentId !== rp.id) {
      // a second payment for one order (Razorpay normally prevents it): its own row, given back
      let extra;
      try {
        extra = await Payment.create({ orderId: `${orderId}#${rp.id}`, paymentId: rp.id, amount: Number(rp.amount), currency: rp.currency || "INR", status: "paid", bookingId: payment.bookingId, propertyId: payment.propertyId, paymentMethod: method, razorpayStatus: rp.status, paidAt: new Date() });
      } catch (err) {
        if (!inventory.isDuplicateKeyError(err)) throw err;
        const again = await Payment.findOne({ paymentId: rp.id });
        const replayed = again && (await recordedAlready(again, rp, { capturedMs, source }));
        if (replayed) return replayed;
        throw err;
      }
      return lateCapture({ paymentRow: extra, capturedMs, source });
    }
    const current = await Payment.findById(payment._id);
    const raced = current && (await recordedAlready(current, rp, { capturedMs, source }));
    if (raced) return raced;
    throw new PaymentError(409, "PAYMENT_STATE", `Order is ${payment.status}`);
  }

  const updated = await Payment.findOneAndUpdate(
    { _id: payment._id, status: "created" },
    {
      $set: {
        status: "paid",
        paymentId: rp.id,
        paymentMethod: paymentMethod || rp.method || "unknown",
        razorpayStatus: rp.status,
        paidAt: new Date(),
      },
    },
    { new: true },
  );
  if (!updated) {
    // Lost the race to the other path (callback vs webhook).
    const current = await Payment.findById(payment._id);
    const replay = current && (await recordedAlready(current, rp, { capturedMs, source }));
    if (replay) return replay;
    throw new PaymentError(409, "PAYMENT_STATE", `Order is ${current ? current.status : "unknown"}`);
  }
  return applyToBooking(updated, rp, { orderId, capturedMs, source });
}

// The step after the payment row says "paid": the money goes to its booking,
// or (closed, already paid, hold lapsed) is owed back.
async function applyToBooking(updated, rp, { orderId, capturedMs, source }) {
  const booking = await Booking.findById(updated.bookingId);
  // Closed, already paid, or the hold lapsed before Razorpay captured: no booking for this money.
  if (!booking || TERMINAL.includes(booking.status) || booking.paymentStatus === "paid" || holdLapsed(booking, capturedMs)) {
    return lateCapture({ paymentRow: updated, capturedMs, source });
  }
  const listing = await ListingProperty.findById(booking.propertyId).select("bookingType basePrice checkinTime").lean();
  const manual = !!(listing && listing.bookingType && listing.bookingType.manual);
  const nextStatus = manual ? "pending" : "confirmed";
  // A request waits for the host until its deadline (services/requestExpiry.js),
  // counted from when the host can first hear of it: now.
  const paidNow = new Date();
  const deadline = manual && booking.status === "pending" ? cancellationPolicy.requestDeadline(booking, listing, paidNow) : null;
  const nights = inventory.nightsBetween(booking.checkIn, booking.checkOut);

  // The captured amount must be the server's quote for the stay. Orders
  // opened by this backend always are (create-order enforces it); an order
  // opened by the pre-S backend carries whatever the client sent, so it is
  // checked against the booking's locked quote or, failing that, a fresh
  // one. Money already captured is never refunded here: the booking is
  // queued for an admin instead of being confirmed.
  let expectedPaise = booking.quote && booking.quote.totalPaise;
  if (!Number.isFinite(expectedPaise)) {
    try {
      expectedPaise = quoteStay({ basePrice: listing && listing.basePrice, nights: nights.length }).totalPaise;
    } catch (err) {
      expectedPaise = null;
    }
  }
  if (expectedPaise === null || updated.amount !== expectedPaise) {
    await attention.flag(booking._id, "amount_mismatch", {
      orderId,
      paymentId: rp.id,
      capturedPaise: updated.amount,
      expectedPaise,
      source,
    });
    const flagged = await Booking.findById(booking._id);
    return { payment: updated, booking: flagged, alreadyProcessed: false, source, needsAttention: "amount_mismatch" };
  }

  // Conditional on the booking being exactly as read: one cancelled (or paid
  // through another order) in between does not come back to life.
  const applied = await Booking.findOneAndUpdate(
    { _id: booking._id, paymentStatus: "unpaid", status: booking.status },
    {
      $set: {
        paymentStatus: "paid",
        payment: updated._id,
        status: booking.status === "pending" ? nextStatus : booking.status,
        holdExpiresAt: null,
        updatedAt: new Date(),
        ...(deadline ? { requestExpiresAt: deadline, requestRemindAt: cancellationPolicy.requestReminderAt(paidNow, deadline) } : {}),
      },
    },
    { new: true },
  );
  if (!applied) return lateCapture({ paymentRow: updated, capturedMs, source });

  const secured = await inventory.securePermanent({ propertyId: booking.propertyId, bookingId: booking._id, nights });
  if (!secured.ok) {
    // The hold expired and another booking took some nights before this
    // payment completed. Money has been taken; never confirm silently.
    await Booking.updateOne(
      { _id: booking._id },
      { $set: { status: "pending" } },
    );
    await attention.flag(booking._id, "inventory_conflict", {
      orderId,
      paymentId: rp.id,
      source,
      takenBy: [...new Set((secured.conflicts || []).map((c) => String(c.bookingId)))],
    });
  }
  const fresh = await Booking.findById(booking._id);
  return { payment: updated, booking: fresh, alreadyProcessed: false, source };
}

module.exports = {
  PaymentError,
  createOrderForBooking,
  verifySignature,
  applyPaymentSuccess,
  freshQuoteForBooking,
  quoteShape,
  UNVERIFIED_MESSAGE,
  commitmentRefusal,
};
