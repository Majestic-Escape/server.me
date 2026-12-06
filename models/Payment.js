const mongoose = require("mongoose");

const paymentSchema = new mongoose.Schema({
  orderId: {
    type: String,
    required: true,
    unique: true,
  },
  paymentId: {
    type: String,
    unique: true,
    sparse: true,
  },
  amount: {
    type: Number,
    required: true,
  },

  currency: {
    type: String,
    default: "INR",
  },

  status: {
    type: String,
    enum: ["created", "paid", "failed", "refund initiated", "refunded"],
    default: "created",
  },
  bookingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Booking",
    required: true,
  },
  propertyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "ListingProperty",
    required: true,
  },
  paymentType: {
    type: String,
    enum: ["pay-in", "pay-out", "refunded"],
    default: "pay-in",
  },
  paymentMethod: {
    type: String,
    default: "unknown",
  },
  customerDetails: {
    name: String,
    email: String,
    contact: String,
  },
  // --- Batch S ---
  // Razorpay-side facts recorded at verification (status as fetched).
  razorpayStatus: { type: String, default: null },
  paidAt: { type: Date, default: null },
  // Refund bookkeeping: one refund per payment, recorded with the Razorpay
  // refund id so a retry can never issue a second refund.
  refundId: { type: String, default: null },
  refundAmount: { type: Number, default: null },
  refundInitiatedAt: { type: Date, default: null },
  refundedAt: { type: Date, default: null },
  // A refund owed for this captured payment (services/refunds.js): recorded
  // once when its booking closes with a refund due, or when the payment landed
  // on a booking that had already closed; then settled until done.
  //   owed      - not accepted by Razorpay yet (a failed attempt keeps it owed)
  //   pending   - Razorpay accepted it, the bank has not confirmed yet
  //   processed - refunded
  //   dismissed - settled outside the system by an admin
  refundDue: {
    type: new mongoose.Schema(
      {
        status: { type: String, enum: ["owed", "pending", "processed", "dismissed"] },
        reason: String,
        amountPaise: Number,
        owedAt: Date,
        attempts: { type: Number, default: 0 },
        // times the bank returned an accepted refund (each re-issue costs a fee)
        bounces: { type: Number, default: 0 },
        nextAttemptAt: Date,
        // one settler at a time: a lease, and the token of whoever holds it
        lockedUntil: Date,
        lockToken: String,
        lastError: String,
        checkedAt: Date,
        processedAt: Date,
        // the speed Razorpay actually processed the refund at ("instant" | "normal"), so the guest is told the truth about when it lands
        speed: String,
        alertedAt: Date,
        // the refund status the guest was last told; a later change is mailed once
        guestToldStatus: String,
        dismissedBy: String,
        note: String,
      },
      { _id: false },
    ),
    default: undefined,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// At most one open (created) order per booking: the order-creation lock.
paymentSchema.index(
  { bookingId: 1 },
  { unique: true, partialFilterExpression: { status: "created" } },
);

module.exports = mongoose.model("Payment", paymentSchema);
