const mongoose = require("mongoose");
const bookingSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  source: { type: String, enum: ["local", "ical"], default: "local" }, // 'ical' = imported
  action: { type: String, enum: ["user", "host"], default: "user" },
  sourceId: { type: String, default: null }, // UID from VEVENT to dedupe imports
  propertyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "ListingProperty",
    required: true,
  },
  payment: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Payment",
  },
  hostId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  checkIn: { type: Date, required: true },
  checkOut: { type: Date, required: true },
  price: { type: Number, required: true },
  subTotal: { type: Number, required: true },
  currency: { type: String, default: "USD" },
  status: {
    type: String,
    enum: ["pending", "confirmed", "rejected", "cancelled"],
    default: "pending",
  },
  paymentStatus: {
    type: String,
    enum: ["paid", "unpaid", "refunded"],
    default: "unpaid",
  },
  flag: {
    type: Boolean,
    default: false,
  },
  cancellationPolicy: {
    type: String,
    enum: ["strict", "moderate", "flexible"],
    default: "moderate",
  },

  guests: {
    type: Number,
    default: 1,
  },
  adults: {
    type: Number,
    default: 1,
  },
  children: {
    type: Number,
  },
  infants: {
    type: Number,
    max: 5,
  },
  nights: {
    type: Number,
  },
  guestData: {
    adults: [
      {
        name: { type: String, required: true },
        age: { type: Number, required: false }, // Optional for adults
      },
    ],
    children: [
      {
        name: { type: String, required: true },
        age: { type: Number, required: true }, // Usually required for kids
      },
    ],
  },

  reviewed: {
    type: Boolean,
    default: false,
  },
  hostReviewed: {
    type: Boolean,
    default: false,
  },
  refundAmount: Number,
  // How a closed booking closed: guest_cancelled | request_withdrawn |
  // request_expired | host_declined | host_cancelled | admin_cancelled |
  // hold_cancelled | hold_expired (a payment landed after the checkout hold
  // lapsed). The money side lives on the payment (Payment.refundDue).
  closedReason: { type: String, default: undefined },
  // Why the host cancelled a confirmed stay (HOST_CANCEL_REASONS, shown to the guest).
  hostCancelReason: { type: String, default: undefined },
  // On a host calendar block: the guest booking whose host cancellation made it.
  // Such a block keeps the nights closed and only an admin can reopen them (Airbnb's rule).
  blockFor: { type: mongoose.Schema.Types.ObjectId, ref: "Booking", default: undefined },
  // On a host-cancelled guest booking: its nights go to a block, never back on sale
  // (services/bookingClosure.js keepNightsBlocked, finished by reconcile()).
  blockNights: { type: Boolean, default: undefined },
  closedAt: { type: Date, default: undefined },
  // every step after the closing write (refund recorded, nights released) is done (services/bookingClosure.js reconcile)
  closeSettledAt: { type: Date, default: undefined },
  // Decided in the same write as the close: "full" refund due, or "none".
  // Lets booking maintenance finish a close that stopped half-way.
  refundDecision: { type: String, default: undefined },
  // Request-to-book: the host answers by this time or the request expires
  // with a full refund (services/cancellationPolicy.js#requestDeadline).
  requestExpiresAt: { type: Date, default: undefined },
  // ...and is reminded once at this time (services/requestExpiry.js#remindDue).
  requestRemindAt: { type: Date, default: undefined },
  // --- Batch S: server-authoritative fields ---
  // The quote the customer confirmed, in integer paise. Razorpay orders are
  // created from a *fresh* quote which must equal this; otherwise the customer
  // is asked to reconfirm (PRICE_CHANGED). A booking is never silently
  // repriced.
  quote: {
    basePrice: Number,
    nights: Number,
    subTotalPaise: Number,
    serviceFeePaise: Number,
    gstPaise: Number,
    totalPaise: Number,
    currency: { type: String, default: "INR" },
  },
  // The house facts the guest booked under (check-in / check-out hours,
  // cancellation terms, rules — masked as guests saw them), taken from the
  // listing's public view when the booking is made. A guest of a listing that
  // is no longer public reads these instead of the current, possibly
  // unpublished, listing text (docs/listing-visibility.md). Absent on
  // bookings made before it existed and on host blocks.
  listingSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
  // While unpaid, the reserved nights are a hold that expires at this time.
  holdExpiresAt: { type: Date, default: null },
  // Optional client-supplied Idempotency-Key (unique when present).
  idempotencyKey: { type: String, default: undefined },
  // SyncGuard: when an admin last moved the stay's dates (echo evidence)
  datesChangedAt: { type: Date, default: undefined },
  // Side effects that must happen exactly once.
  notifications: {
    paidAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    // Lease of the paid / confirmed claim (services/bookingNotifications.js#claimStep):
    // set while its mails go out, cleared when they are done. A lease that ran out
    // means the delivery was cut off part-way, so it is taken over. Absent on
    // claims made before leases existed, which are never taken over.
    paidLeaseUntil: { type: Date },
    confirmedLeaseUntil: { type: Date },
    attentionAt: { type: Date, default: null },
    // a request's "please answer" reminder to the host went out
    requestReminderAt: { type: Date, default: null },
    // the closing mails (cancelled, declined, expired...) all went out, or none were due
    closedAt: { type: Date, default: null },
    // ops were told this stay is above the online payment limit (services/attention.js#overPaymentLimit)
    overLimitAlertAt: { type: Date, default: null },
    // ops were told Razorpay refused this booking's order (services/attention.js#orderFailed)
    orderFailedAlertAt: { type: Date, default: null },
    // "<flow>:<recipient>" of every e-mail already delivered, so a retried
    // step never mails the same person twice (services/bookingNotifications.js).
    sent: { type: [String], default: [] },
  },
  // Operational queue (services/attention.js): set when money was taken but
  // the booking cannot be honoured as-is — "inventory_conflict" (the hold was
  // lost before payment completed) or "amount_mismatch" (the captured amount
  // is not the server quote). Cleared by an admin resolution, never
  // automatically; nothing is refunded or rebooked without a human.
  needsAttention: { type: String, default: null },
  attentionDetails: { type: mongoose.Schema.Types.Mixed, default: null },
  attentionResolvedAt: { type: Date, default: null },
  attentionResolution: { type: String, default: null },
  // --- SyncGuard (docs/syncguard.md §2.2): provenance of an imported
  // (source: "ical") row. One row per (connection, external key); the
  // availability readers keep using status/paymentStatus exactly as before.
  external: {
    type: new mongoose.Schema(
      {
        connectionId: { type: mongoose.Schema.Types.ObjectId, ref: "ExternalCalendar" },
        channel: String,
        key: String, // UID, or UID#date for recurrences / split duplicates
        uid: String,
        // blocking: active | missing (absent, awaiting confirmation) |
        //           orphaned (its connection was disconnected; kept until the host releases it)
        // released: cancelled | removed | released
        state: String,
        kind: String, // reserved | blocked | unknown (provider hint)
        fingerprint: String,
        firstSeenAt: Date,
        lastChangedAt: Date,
        missingSince: Date,
        missingSyncs: Number,
        missingMass: Boolean,
        // kept blocking while absent until the host confirms (the link was
        // replaced without the host saying so — legacy endpoint)
        hostHold: Boolean,
        releasedAt: Date,
        releaseReason: String,
        // Possible echo (services/calendarSync/echo.js): still blocks and
        // still conflicts; only withheld from propagation.
        echo: {
          suspect: Boolean,
          since: Date,
          uncoveredSince: Date,
          promotedAt: Date,
        },
        conflict: {
          at: Date,
          kind: String, // paid_booking | external_overlap
          withBookingIds: [mongoose.Schema.Types.ObjectId],
          nights: [String],
          // a possible echo carrying a verified provider block marker
          // (Airbnb "Not available"): shown to the host, no alert e-mail
          likelyMirror: Boolean,
          notifiedAt: Date,
          // every paid booking it collides with is in the admin queue
          adminFlaggedAt: Date,
          // the paid bookings already in the admin queue for this conflict
          adminFlaggedFor: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
        },
        rev: { type: Number, default: 0 },
      },
      { _id: false },
    ),
    default: undefined,
  },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

bookingSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
bookingSchema.index({ propertyId: 1, checkIn: 1, checkOut: 1 });
bookingSchema.index({ needsAttention: 1 }, { partialFilterExpression: { needsAttention: { $type: "string" } } });
// SyncGuard: one row per external event per connection (database invariant).
// Created by scripts/syncguard-migrate.js --create-indexes.
bookingSchema.index(
  { "external.connectionId": 1, "external.key": 1 },
  { unique: true, name: "external_connection_key", partialFilterExpression: { "external.connectionId": { $exists: true } } },
);

const Booking = mongoose.model("Booking", bookingSchema);

module.exports = Booking;
