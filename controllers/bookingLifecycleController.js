// Booking lifecycle with the server as the authority (Batch S).
//
// Replaces the old createBooking / markBookingAsPaid / confirm* / cancel* /
// terminate* / update / delete / unblock handlers in bookingController.js.
// Nothing financial or inventory-related is taken from the request body:
// identity comes from the token, price from services/pricing.js, nights from
// the validated dates, availability from services/inventory.js, and every
// status change is a conditional update.
const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const BookingNight = require("../models/BookingNight");
const Payment = require("../models/Payment");
const ListingProperty = require("../models/ListingProperty");
const inventory = require("../services/inventory");
const { quoteStay, zeroQuote } = require("../services/pricing");
const { PaymentError, commitmentRefusal } = require("../services/payments");
const refunds = require("../services/refunds");
const policy = require("../services/cancellationPolicy");
const requestExpiry = require("../services/requestExpiry");
const { closeBooking, publicRefund } = require("../services/bookingClosure");
const calendarSync = require("../services/calendarSync");
const notify = require("../services/bookingNotifications");
const attention = require("../services/attention");
const authz = require("../middleware/authz");
const { isObjectId, rejectInvalidId } = require("../middleware/validateObjectId");
const { bookingForActor } = require("../utils/bookingView");
const { bookingListingSnapshot } = require("../utils/sanitizeResponse");
const { detectContactInParts } = require("../utils/contactModeration");
const adminAudit = require("../services/adminAudit");

// Product limits are OFF unless configured: neither the pre-S backend nor the
// booking calendar (which only disables past and taken dates) ever limited
// stay length or how far ahead a stay may start, and introducing such a rule
// is a business decision, not a hardening step. MAX_BOOKING_NIGHTS /
// MAX_BOOKING_HORIZON_DAYS enable a limit when set (> 0). What always
// applies is the abuse ceiling below: one request cannot hold more than a
// year of nights (the same cap host calendar blocks already have).
const MAX_BOOKING_NIGHTS = Number(process.env.MAX_BOOKING_NIGHTS) || 0;
const MAX_BOOKING_HORIZON_DAYS = Number(process.env.MAX_BOOKING_HORIZON_DAYS) || 0;
const ABUSE_MAX_NIGHTS = 366;
const MAX_GUEST_ROWS = 50;
const POPULATE = "userId hostId propertyId payment";
const TERMINAL = ["rejected", "cancelled"];

function fail(res, status, code, message, extra = {}) {
  return res.status(status).json({ success: false, code, message, statusCode: status, ...extra });
}

// SyncGuard (docs/syncguard.md §6): a row imported from an OTA calendar
// mirrors a booking Majestic does not own. Cancelling or deleting it here
// would reopen nights the OTA still sells as booked — and nothing would put
// them back, because the OTA's feed has not changed. It ends when the OTA
// cancels it, or by the host's explicit release under Calendar sync.
const IMPORTED_SOURCES = ["ical", "ical_parked"];
const IMPORTED_MESSAGE = "This stay comes from a connected booking site. Cancel it on that site — Majestic then frees the dates automatically — or release the dates under Calendar → Calendar sync.";
function refuseImported(res, booking) {
  if (!booking || !IMPORTED_SOURCES.includes(booking.source)) return false;
  fail(res, 409, "EXTERNAL_BOOKING", IMPORTED_MESSAGE);
  return true;
}
function handleError(res, err, fallback = "Request failed") {
  if (err instanceof PaymentError) return fail(res, err.status, err.code, err.message, err.extra);
  console.error(fallback, err);
  return fail(res, 500, "SERVER_ERROR", fallback);
}
function nonNegInt(v, fallback = 0) {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}
// Same rule the old checkout applied client-side: the first policy flag that
// is true, in the order the listing stores them (moderate is the default).
function policyFromListing(listing) {
  const ct = listing.cancellationType || {};
  const hit = Object.entries(ct).find(([key, v]) => v === true && ["strict", "moderate", "flexible"].includes(key));
  return hit ? hit[0] : "moderate";
}
function sanitizeGuestData(raw) {
  const clean = { adults: [], children: [] };
  if (!raw || typeof raw !== "object") return clean;
  for (const key of ["adults", "children"]) {
    const rows = Array.isArray(raw[key]) ? raw[key].slice(0, MAX_GUEST_ROWS) : [];
    clean[key] = rows
      .filter((r) => r && typeof r.name === "string" && r.name.trim())
      .map((r) => ({ name: String(r.name).trim().slice(0, 120), age: Number.isFinite(Number(r.age)) ? Number(r.age) : undefined }));
  }
  return clean;
}

// Traveller names reach the host (check-in register, guest-list PDF) — the one
// place a guest's typed name is shown in full — so they must not be a side
// channel: the names of one booking are judged together by the contact
// detector (a phone number, email, handle, link or payment id split across
// rows is still one identifier). Unlike account names they are free text
// otherwise ("Aarav (2 yrs)", "Guest 2" pass) — contact lock-down.
function guestDataProblem(guestData) {
  const names = [];
  for (const key of ["adults", "children"]) for (const r of guestData[key] || []) names.push(r.name);
  if (!names.length) return null;
  if (detectContactInParts(names).status === "blocked") return "Traveller names may not contain phone numbers, email addresses, links, social handles or payment details";
  return null;
}

// Validates and normalises the stay window. Instants are kept as sent (the
// wire format every reader already uses); nights come from the UTC days.
function validateStay(checkIn, checkOut, { forBlock = false } = {}) {
  const inDate = new Date(checkIn);
  const outDate = new Date(checkOut);
  if (Number.isNaN(inDate.getTime()) || Number.isNaN(outDate.getTime())) {
    return { error: "Invalid date format" };
  }
  const nights = inventory.nightsBetween(inDate, outDate);
  if (!nights.length) return { error: "checkIn must be earlier than checkOut" };
  if (nights.length > ABUSE_MAX_NIGHTS) return { error: "Stays and blocks are limited to one year" };
  if (!forBlock) {
    const today = inventory.utcDay(new Date());
    // The calendar already refuses past dates; the server allows one day of
    // grace so a same-day check-in chosen west of UTC is not "yesterday".
    if (nights[0].getTime() < today.getTime() - inventory.DAY_MS) return { error: "checkIn cannot be in the past" };
    if (MAX_BOOKING_NIGHTS > 0 && nights.length > MAX_BOOKING_NIGHTS) {
      return { error: `Stays are limited to ${MAX_BOOKING_NIGHTS} nights` };
    }
    if (MAX_BOOKING_HORIZON_DAYS > 0 && (nights[0] - today) / inventory.DAY_MS > MAX_BOOKING_HORIZON_DAYS) {
      return { error: `Bookings can be made up to ${MAX_BOOKING_HORIZON_DAYS} days ahead` };
    }
  }
  return { inDate, outDate, nights };
}

async function loadBooking(res, bookingId, populate = POPULATE) {
  if (!isObjectId(bookingId)) {
    fail(res, 400, "INVALID_ID", "Invalid bookingId");
    return null;
  }
  const booking = await Booking.findById(bookingId).populate(populate);
  if (!booking) {
    fail(res, 404, "BOOKING_NOT_FOUND", "Booking not found");
    return null;
  }
  return booking;
}

// ---------------------------------------------------------------------------
// POST /booking/   (guest booking, or host calendar block with action: "host")
// ---------------------------------------------------------------------------
exports.createBooking = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    if (!actor || actor.kind !== "user" || !actor.user) return fail(res, 403, "FORBIDDEN", "Only signed-in users can book");
    const body = req.body || {};
    const { propertyId, checkIn, checkOut } = body;
    if (!propertyId || !checkIn || !checkOut) {
      return fail(res, 400, "VALIDATION", "propertyId, checkIn and checkOut are required");
    }
    if (rejectInvalidId(res, propertyId, "propertyId")) return;
    const listing = await ListingProperty.findById(propertyId).lean();
    if (!listing) return fail(res, 404, "LISTING_NOT_FOUND", "Listing not found");
    if (!listing.host) return fail(res, 409, "LISTING_INACTIVE", "This stay is not bookable");

    const isHostBlock = body.action === "host";
    if (isHostBlock && !authz.isListingHost(actor, listing)) {
      return fail(res, 403, "FORBIDDEN", "Only the listing's host can block dates");
    }
    // only a public listing (live, not under a moderation ban) is bookable
    if (!isHostBlock && (listing.status !== "active" || listing.ban === true)) {
      return fail(res, 409, "LISTING_INACTIVE", "This stay is no longer available for booking");
    }

    const stay = validateStay(checkIn, checkOut, { forBlock: isHostBlock });
    if (stay.error) return fail(res, 400, "INVALID_DATES", stay.error);
    const { inDate, outDate, nights } = stay;

    // Guests (blocks carry the fixed 1/0/0 the calendar sends).
    const adults = isHostBlock ? 1 : nonNegInt(body.adults, null);
    const children = isHostBlock ? 0 : nonNegInt(body.children, 0);
    const infants = isHostBlock ? 0 : nonNegInt(body.infants, 0);
    if (adults === null || adults < 1 || children === null || infants === null) {
      return fail(res, 400, "INVALID_GUESTS", "adults must be at least 1; children and infants must be whole numbers");
    }
    const capacity = Number(listing.guests);
    if (!isHostBlock && Number.isFinite(capacity) && capacity > 0 && adults + children > capacity) {
      return fail(res, 400, "OVER_CAPACITY", `This stay allows up to ${capacity} guests`);
    }
    const guestData = sanitizeGuestData(body.guestData);
    const travellerProblem = guestDataProblem(guestData);
    if (travellerProblem) return fail(res, 422, "CONTACT_INFO_NOT_ALLOWED", travellerProblem, { fields: ["guestData"] });

    // Authoritative price.
    let quote;
    if (isHostBlock) {
      quote = zeroQuote(nights.length);
    } else {
      try {
        quote = quoteStay({ basePrice: listing.basePrice, nights: nights.length });
      } catch (err) {
        return fail(res, 409, "PRICING_UNAVAILABLE", "Pricing for this stay is unavailable right now");
      }
    }

    // Optional idempotency key: an exact replay returns the same booking.
    const idemKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"].slice(0, 200) : undefined;
    if (idemKey) {
      const replay = await Booking.findOne({ idempotencyKey: `${actor.id}:${idemKey}` });
      if (replay) return res.status(200).json({ success: true, data: replay, replayed: true });
    }

    // SyncGuard (docs/syncguard.md §7): re-verify the listing's connected OTA
    // calendars before taking inventory. An OTA booking found now claims its
    // nights first (the reservation below then answers 409); a calendar that
    // cannot be verified refuses the booking — Majestic does not sell a
    // single-unit night it cannot check. Host blocks need no check.
    if (!isHostBlock) {
      const verified = await calendarSync.ensureVerified(listing._id, { context: "create_booking", checkOut });
      if (!verified.ok) {
        const r = commitmentRefusal(verified);
        return fail(res, 409, r.code, r.message, { channels: verified.channels });
      }
    }

    const bookingId = new mongoose.Types.ObjectId();
    const reserved = await inventory.reserveNights({
      propertyId: listing._id,
      nights,
      bookingId,
      kind: isHostBlock ? "block" : "booking",
    });
    if (!reserved.ok) {
      // Same user, same dates, still-open hold → idempotent double submit.
      if (!isHostBlock) {
        const ownerIds = [...new Set(reserved.conflicts.map((c) => String(c.bookingId)))];
        const own = await Booking.findOne({
          _id: { $in: ownerIds },
          userId: actor.id,
          propertyId: listing._id,
          checkIn: inDate,
          checkOut: outDate,
          status: "pending",
          paymentStatus: "unpaid",
          holdExpiresAt: { $gt: new Date() },
        });
        if (own) {
          // The listing may have been repriced since the first submit (the
          // client re-quoted and the customer confirmed the new figure). An
          // unpaid hold is moved to the fresh quote; create-order still
          // verifies the client's amount against it, so nothing unseen is
          // ever charged.
          if (!own.quote || own.quote.totalPaise !== quote.totalPaise) {
            await Booking.updateOne(
              { _id: own._id, status: "pending", paymentStatus: "unpaid" },
              {
                $set: {
                  price: quote.total,
                  subTotal: quote.subTotal,
                  quote: {
                    basePrice: quote.basePrice,
                    nights: quote.nights,
                    subTotalPaise: quote.subTotalPaise,
                    serviceFeePaise: quote.serviceFeePaise,
                    gstPaise: quote.gstPaise,
                    totalPaise: quote.totalPaise,
                    currency: "INR",
                  },
                  updatedAt: new Date(),
                },
              },
            );
            const repriced = await Booking.findById(own._id);
            return res.status(200).json({ success: true, data: repriced, replayed: true, repriced: true });
          }
          return res.status(200).json({ success: true, data: own, replayed: true });
        }
      }
      // SyncGuard metric: a direct booking stopped by an imported OTA booking.
      if (reserved.conflicts.some((c) => c.kind === "ical")) calendarSync.recordPrevented(listing._id);
      return fail(res, 409, "DATES_UNAVAILABLE", "Selected dates overlap with an existing booking");
    }

    // Secondary check for legacy rows that predate the night index.
    const legacyOverlap = await Booking.exists({
      propertyId: listing._id,
      status: { $nin: TERMINAL },
      paymentStatus: "paid",
      checkIn: { $lt: outDate },
      checkOut: { $gt: inDate },
    });
    if (legacyOverlap) {
      await inventory.releaseNights(bookingId);
      return fail(res, 409, "DATES_UNAVAILABLE", "Selected dates overlap with an existing booking");
    }

    const booking = new Booking({
      _id: bookingId,
      userId: actor.id,
      hostId: listing.host,
      propertyId: listing._id,
      source: "local",
      action: isHostBlock ? "host" : "user",
      checkIn: inDate,
      checkOut: outDate,
      nights: nights.length,
      guests: adults + children,
      adults,
      children,
      infants,
      guestData,
      price: quote.total,
      subTotal: quote.subTotal,
      currency: "INR",
      cancellationPolicy: policyFromListing(listing),
      status: isHostBlock ? "confirmed" : "pending",
      paymentStatus: isHostBlock ? "paid" : "unpaid",
      quote: {
        basePrice: quote.basePrice,
        nights: quote.nights,
        subTotalPaise: quote.subTotalPaise,
        serviceFeePaise: quote.serviceFeePaise,
        gstPaise: quote.gstPaise,
        totalPaise: quote.totalPaise,
        currency: "INR",
      },
      holdExpiresAt: isHostBlock ? null : inventory.holdExpiry(),
      idempotencyKey: idemKey ? `${actor.id}:${idemKey}` : undefined,
      // what the guest is booking under (docs/listing-visibility.md)
      listingSnapshot: isHostBlock ? undefined : bookingListingSnapshot(listing),
    });
    try {
      await booking.save();
    } catch (err) {
      await inventory.releaseNights(bookingId);
      if (inventory.isDuplicateKeyError(err) && idemKey) {
        const replay = await Booking.findOne({ idempotencyKey: `${actor.id}:${idemKey}` });
        if (replay) return res.status(200).json({ success: true, data: replay, replayed: true });
      }
      throw err;
    }
    // A host block may target a pending listing, which an admin may be
    // deleting at this very moment (Batch A2). The delete's blocker check
    // cannot see an insert that lands after its snapshot, so the block
    // re-checks the listing and undoes itself if the listing is gone; the
    // delete's post-commit sweep covers the remaining interleavings.
    if (isHostBlock) {
      const stillThere = await ListingProperty.exists({ _id: listing._id });
      if (!stillThere) {
        await Booking.deleteOne({ _id: booking._id });
        await inventory.releaseNights(booking._id);
        return fail(res, 404, "LISTING_NOT_FOUND", "Listing not found");
      }
    }
    return res.status(201).json({ success: true, data: booking });
  } catch (err) {
    return handleError(res, err, "createBooking error");
  }
};

// ---------------------------------------------------------------------------
// POST /booking/updateStatus  — legacy client call after payment.
// The payment itself is recorded by /payment/verify-payment (or the webhook);
// this endpoint only sends the notifications, once.
// ---------------------------------------------------------------------------
exports.markBookingAsPaid = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    const booking = await loadBooking(res, req.body.bookingId);
    if (!booking) return;
    if (!(authz.isBookingGuest(actor, booking) || authz.isAdmin(actor))) return authz.forbid(res);
    if (booking.needsAttention) {
      return fail(res, 409, "UNDER_REVIEW", "Payment received; the booking is being reviewed by our team", { needsAttention: booking.needsAttention });
    }
    if (booking.paymentStatus !== "paid") {
      return fail(res, 409, "PAYMENT_NOT_RECORDED", "Payment has not been verified for this booking");
    }
    // a booking closed meanwhile never gets its "booked" mails (or the host's contact)
    if (TERMINAL.includes(booking.status)) return changed(res, booking);
    const sent = await sendPaidNotifications(booking);
    // closed between the read above and the send
    if (sent.skipped) return changed(res, await Booking.findById(booking._id).select("status closedReason").lean());
    if (sent.error === "PAYMENT_NOT_FOUND") return fail(res, 404, "PAYMENT_NOT_FOUND", "Payment not found");
    if (sent.error) return fail(res, 502, "NOTIFY_FAILED", "Booking is paid but notifications could not be sent");
    return res.status(200).json({ success: true, data: bookingForActor(booking, actor), alreadyNotified: !!sent.alreadyNotified });
  } catch (err) {
    return handleError(res, err, "markBookingAsPaid error");
  }
};

// The post-payment e-mails (host/admins/guest, invoice) exactly once.
const sendPaidNotifications = (booking) => notify.deliverPaid(booking);

// PATCH /booking/instant/confirm — legacy client call; confirmation itself
// happened at payment for instant-book listings. Only schedules reminders once.
exports.confirmInstantBooking = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    const booking = await loadBooking(res, req.body.bookingId);
    if (!booking) return;
    if (!(authz.isBookingGuest(actor, booking) || authz.isAdmin(actor))) return authz.forbid(res);
    if (booking.needsAttention) return fail(res, 409, "UNDER_REVIEW", "Payment received; the booking is being reviewed by our team", { needsAttention: booking.needsAttention });
    if (booking.paymentStatus !== "paid") return fail(res, 409, "PAYMENT_NOT_RECORDED", "Payment has not been verified for this booking");
    if (booking.status !== "confirmed") return fail(res, 409, "NOT_CONFIRMED", "This booking requires host approval");
    await notify.deliverInstantConfirmed(booking); // once; a failure is logged and retried by the sweep
    return res.status(200).json({ success: true });
  } catch (err) {
    return handleError(res, err, "confirmInstantBooking error");
  }
};

// PATCH /booking/host/confirm — host approves a paid, manual booking.
exports.confirmBooking = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    const booking = await loadBooking(res, req.body.bookingId);
    if (!booking) return;
    if (!(authz.isBookingHost(actor, booking) || authz.isAdmin(actor))) return authz.forbid(res);
    if (booking.needsAttention) return fail(res, 409, "UNDER_REVIEW", "This booking is being reviewed by the Majestic Escape team", { needsAttention: booking.needsAttention });
    if (booking.status === "confirmed") return res.status(200).json({ success: true, alreadyConfirmed: true });
    if (TERMINAL.includes(booking.status)) return changed(res, booking);
    if (booking.paymentStatus !== "paid") return fail(res, 409, "PAYMENT_NOT_RECORDED", "Booking is not paid");
    const now = new Date();
    // Past its deadline a request can no longer be accepted: it expires now
    // (the guest is refunded) whether or not the clock got there first.
    if (booking.requestExpiresAt && booking.requestExpiresAt <= now) {
      const expired = await requestExpiry.expireOne(booking._id, { now });
      // closed some other way at this very moment (the guest withdrew): say that instead
      if (!expired.expired) return changed(res, await Booking.findById(booking._id).select("status closedReason").lean());
      return fail(res, 409, "REQUEST_EXPIRED", "This request expired before it was accepted, so the guest gets a full refund and the dates are open again.", { status: "cancelled", closedReason: "request_expired" });
    }
    // Conditional on the request still being open and in time: the guest
    // withdrawing or the request expiring at this very moment wins or loses as a whole.
    const updated = await Booking.findOneAndUpdate(
      { _id: booking._id, status: "pending", paymentStatus: "paid", $or: [{ requestExpiresAt: null }, { requestExpiresAt: { $gt: now } }] },
      { $set: { status: "confirmed", updatedAt: now } },
      { new: true },
    ).populate(POPULATE);
    if (!updated) return changed(res, await Booking.findById(booking._id).select("status closedReason").lean());
    const payment = updated.payment || (await Payment.findOne({ bookingId: updated._id, status: { $in: ["paid", "refund initiated", "refunded"] } }));
    if (!payment) return fail(res, 404, "PAYMENT_NOT_FOUND", "Payment not found");
    await notify.deliverHostConfirmed(updated, payment); // once; a failure is logged and retried by the sweep
    return res.status(200).json({ success: true });
  } catch (err) {
    return handleError(res, err, "confirmBooking error");
  }
};

// The status a booking has now, for a refused change ("it changed while you looked").
function changed(res, current) {
  const status = current ? current.status : "unknown";
  const reason = (current && current.closedReason) || null;
  const why = {
    request_withdrawn: "The guest withdrew this request.",
    request_expired: "This request expired before it was answered.",
    host_declined: "The host declined this request.",
  }[reason];
  return fail(res, 409, TERMINAL.includes(status) ? "ALREADY_CLOSED" : "BOOKING_CHANGED", why || `This booking changed just now (it is ${status}). Refresh to see where it stands.`, { status, closedReason: reason });
}

// Shared closing core: authorise, decide, then ONE conditional status change
// (services/bookingClosure.js): the nights are released and any refund owed
// is settled. A refund that cannot be completed right now stays owed
// (retried, visible to the guest and the admins, ops told) instead of keeping
// the booking open. `expectStatus` (optional): the status the caller's screen
// showed; a click made on an out-of-date screen is refused, never applied to
// the new state (the host accepted while the guest pressed "Withdraw").
// Why a host cancels a confirmed stay (the guest sees it). Airbnb forbids asking
// the guest to cancel instead, so "the guest asked" is not a reason here.
const HOST_CANCEL_REASONS = ["dates_unavailable", "property_issue", "emergency", "other"];

async function cancelCore({ req, res, bookingId, allowed, decide, notifyFn, label, skipNotify }) {
  const actor = await authz.resolveActor(req);
  const booking = await loadBooking(res, bookingId);
  if (!booking) return;
  if (!allowed(actor, booking)) return authz.forbid(res);
  if (refuseImported(res, booking)) return;
  if (TERMINAL.includes(booking.status)) return changed(res, booking);
  const expect = req.body && req.body.expectStatus;
  if (expect !== undefined && expect !== null && expect !== booking.status) return changed(res, booking);
  const now = new Date();
  // Money is driven by the captured payment, not only the booking's paymentStatus:
  // a booking parked in the attention queue (captured, not marked paid) is refundable too.
  // (a host block carries paymentStatus "paid" with no money behind it)
  const paid = booking.action !== "host" && (booking.paymentStatus === "paid" || !!booking.needsAttention);
  const decision = decide(booking, now, actor);
  if (decision.error) return fail(res, 409, decision.error.code, decision.error.message);
  // A host cancelling a confirmed stay: an optional reason the guest sees (old
  // clients send none), and the nights stay blocked (services/bookingClosure.js).
  const hostCancel = decision.closedReason === "host_cancelled" && booking.action !== "host";
  const extra = {};
  if (hostCancel) {
    // only a known code is stored; anything else (an older client's free text) is ignored, never a refusal
    const reason = req.body && req.body.reason;
    if (HOST_CANCEL_REASONS.includes(reason)) extra.hostCancelReason = reason;
  }
  const closed = await closeBooking({ booking, nextStatus: decision.nextStatus, closedReason: decision.closedReason, refund: decision.refund && paid, by: String(actor.id), label, now, extra, blockForHost: hostCancel });
  if (!closed.ok) return changed(res, await Booking.findById(booking._id).select("status closedReason").lean());
  const updated = await Booking.findById(booking._id).populate(POPULATE);
  let mailed = !!(skipNotify && skipNotify(booking)); // nothing to tell anyone
  if (!mailed) {
    try {
      await (decision.notify || notifyFn)(updated, { refund: closed.refund, paid, unclear: closed.refundUnclear });
      if (closed.refund) await refunds.noteTold(closed.paymentRowId, closed.refund.status);
      mailed = true;
    } catch (err) {
      // booking maintenance sends the undelivered ones later (bookingClosure.retryClosureMails)
      console.error(`${label}: notifications failed`, err.message);
    }
  }
  if (mailed) await Booking.updateOne({ _id: booking._id }, { $set: { "notifications.closedAt": new Date() } }).catch(() => {});
  const sent = !!closed.refund && ["pending", "processed"].includes(closed.refund.status);
  return res.status(200).json({
    success: true,
    message: sent
      ? "Refund issued and booking terminated"
      : closed.refund
        ? "Booking cancelled; the refund is owed and being retried"
        : closed.refundUnclear
          ? "Booking cancelled; our team is checking the refund"
          : "Booking cancelled without refund",
    refunded: sent,
    refund: publicRefund(closed.refund),
    refundUnclear: closed.refundUnclear || undefined,
    data: bookingForActor(updated, actor),
  });
}

// From the check-in day (India time) a stay is under way and its host payout
// is due: only Majestic (an admin) can cancel it then.
function stayStarted(b, now, actor) {
  if (authz.isAdmin(actor)) return null;
  const day = inventory.utcDay(b.checkIn);
  const startIST = day ? day.getTime() - 330 * 60_000 : Infinity;
  return now.getTime() >= startIST ? { code: "STAY_STARTED", message: "This stay has started, so it can't be cancelled here. Contact Majestic support if it must be cancelled." } : null;
}

// A request: paid on a request-to-book listing (it carries an answer deadline).
const isRequest = (b) => !!b.requestExpiresAt || !!(b.propertyId && b.propertyId.bookingType && b.propertyId.bookingType.manual);

// The guest's side of a cancellation (PATCH /booking/user/terminate): a request
// the host has not accepted is withdrawn (full refund, any policy); a stay is
// cancelled with the refund the published policy gives, and only before its
// check-in day (from then on only an admin can).
function guestDecision(b, now, actor) {
  // a host's own calendar block is opened from the calendar, never "cancelled" as a stay
  if (b.action === "host") return { error: { code: "NOT_A_STAY", message: "This is a calendar block. Open its nights from your calendar instead." } };
  if (b.status === "pending") {
    if (b.paymentStatus !== "paid" && !b.needsAttention) return { nextStatus: "cancelled", closedReason: "hold_cancelled", refund: false };
    // nothing was ever confirmed for this guest: everything goes back
    return { nextStatus: "cancelled", closedReason: isRequest(b) ? "request_withdrawn" : "guest_cancelled", refund: true, notify: notify.notifyUserTerminated };
  }
  const started = stayStarted(b, now, actor);
  if (started) return { error: started };
  return { nextStatus: "cancelled", closedReason: "guest_cancelled", refund: policy.isRefundable(b, b.propertyId, now), notify: notify.notifyUserTerminated };
}
// A host who booked their own listing is that stay's guest: the guest's rules
// apply to it on the host routes too (a full host-side refund would skip the policy).
const ownStay = (b, actor) => !authz.isAdmin(actor) && authz.isBookingGuest(actor, b);

// PATCH /booking/host/cancel — host declines a request (full refund); on a
// stay already confirmed it is a host cancellation (same rules and mails).
exports.cancelBooking = (req, res) =>
  cancelCore({
    req, res, bookingId: req.body.bookingId, label: "host-reject",
    decide: (b, now, actor) => {
      if (ownStay(b, actor)) return guestDecision(b, now, actor);
      if (b.status === "pending") return { nextStatus: "rejected", closedReason: "host_declined", refund: true };
      const started = stayStarted(b, now, actor);
      return started ? { error: started } : { nextStatus: "cancelled", closedReason: "host_cancelled", refund: true, notify: notify.notifyHostTerminated };
    },
    allowed: (a, b) => authz.isBookingHost(a, b) || authz.isAdmin(a),
    notifyFn: notify.notifyHostRejected,
  }).catch((err) => handleError(res, err, "cancelBooking error"));

// PATCH /booking/admin/cancel — admin cancels (full refund)
exports.cancelAdminBooking = (req, res) =>
  cancelCore({
    req, res, bookingId: req.body.bookingId, label: "admin-cancel",
    decide: () => ({ nextStatus: "cancelled", closedReason: "admin_cancelled", refund: true }),
    allowed: (a) => authz.isAdmin(a),
    notifyFn: notify.notifyAdminCancelled,
  }).catch((err) => handleError(res, err, "cancelAdminBooking error"));

// PATCH /booking/host/terminate — host cancels a stay (full refund)
exports.terminateBooking = (req, res) =>
  cancelCore({
    req, res, bookingId: req.body.bookingId, label: "host-terminate",
    decide: (b, now, actor) => {
      if (ownStay(b, actor)) return guestDecision(b, now, actor);
      const started = stayStarted(b, now, actor);
      return started ? { error: started } : { nextStatus: "cancelled", closedReason: "host_cancelled", refund: true };
    },
    allowed: (a, b) => authz.isBookingHost(a, b) || authz.isAdmin(a),
    notifyFn: notify.notifyHostTerminated,
  }).catch((err) => handleError(res, err, "terminateBooking error"));

// PATCH /booking/user/terminate — the guest withdraws a request the host has
// not accepted yet (full refund, any policy) or cancels a stay (refund per
// the published policy, services/cancellationPolicy.js).
exports.terminateUserBooking = (req, res) =>
  cancelCore({
    req, res, bookingId: req.body.bookingId, label: "user-terminate",
    allowed: (a, b) => authz.isBookingGuest(a, b) || authz.isAdmin(a),
    decide: guestDecision,
    notifyFn: notify.notifyUserTerminated,
    // A guest walking away from an unpaid hold: the host and ops never heard of this booking.
    skipNotify: (booking) => booking.paymentStatus === "unpaid" && !booking.needsAttention,
  }).catch((err) => handleError(res, err, "terminateUserBooking error"));

// "YYYY-MM-DD" (a real calendar day) as its UTC-midnight night; a UTC ("Z")
// date-time of an older client (its 18:30Z host-calendar instants) as the UTC
// day it falls on; anything else (another offset, garbage) is refused.
function nightOf(value) {
  const s = String(value || "");
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? d : null;
  }
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(s) ? inventory.utcDay(s) : null;
}

// The live host block a night belongs to: the ledger owner, or (a previous
// tap stopped after releasing the night, possibly to a connected calendar's
// booking that also covers it) the block whose dates still cover it.
async function blockForNight(propertyId, day) {
  const row = await BookingNight.findOne({ propertyId, date: day }).select("bookingId").lean();
  if (row) {
    const owner = await Booking.findOne({ _id: row.bookingId, status: { $nin: TERMINAL } });
    if (owner && owner.source === "local" && owner.action === "host") return { block: owner };
  }
  const covering = await Booking.find({ propertyId, source: "local", action: "host", status: { $nin: TERMINAL }, checkIn: { $lt: new Date(day.getTime() + 2 * inventory.DAY_MS) }, checkOut: { $gt: new Date(day.getTime() - inventory.DAY_MS) } });
  const block = covering.find((b) => inventory.nightsBetween(b.checkIn, b.checkOut).some((n) => n.getTime() === day.getTime()));
  if (block) return { block };
  return row ? { taken: true } : {};
}

// Opens one night of a block (see unblockDates). Returns null, or an error to answer.
async function openNight(block, day) {
  const nights = inventory.nightsBetween(block.checkIn, block.checkOut);
  const t = day.getTime();
  // A tap that split this block after it was looked up took the night: the caller looks again.
  if (!nights.some((n) => n.getTime() === t)) return { code: "BLOCK_CHANGED" };
  const before = nights.filter((n) => n.getTime() < t);
  const after = nights.filter((n) => n.getTime() > t);
  const nextDay = new Date(t + inventory.DAY_MS);
  const now = new Date();
  // 1. Split (atomic): the nights after become their own block; the original
  //    keeps the nights before AND the tapped night until it is released.
  if (after.length) {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const moved = await Booking.updateOne(
          { _id: block._id, status: block.status, checkIn: block.checkIn, checkOut: block.checkOut },
          { $set: { checkIn: before.length ? block.checkIn : day, checkOut: nextDay, nights: before.length + 1, updatedAt: now } },
          { session },
        );
        if (moved.modifiedCount !== 1) throw Object.assign(new Error("block changed"), { code: "BLOCK_CHANGED" });
        const tail = new Booking({
          userId: block.userId, hostId: block.hostId, propertyId: block.propertyId, source: "local", action: "host",
          checkIn: after[0], checkOut: new Date(after[after.length - 1].getTime() + inventory.DAY_MS), nights: after.length,
          price: 0, subTotal: 0, currency: block.currency, status: block.status, paymentStatus: block.paymentStatus,
          guests: block.guests, adults: block.adults, children: block.children, infants: block.infants, guestData: block.guestData,
          cancellationPolicy: block.cancellationPolicy, quote: zeroQuote(after.length), holdExpiresAt: null, blockFor: block.blockFor,
          // its nights were exported with the original block since it was made (SyncGuard echo evidence)
          createdAt: block.createdAt, updatedAt: now,
        });
        await tail.save({ session });
        await BookingNight.updateMany({ bookingId: block._id, date: { $in: after } }, { $set: { bookingId: tail._id } }, { session });
      });
    } catch (err) {
      if (err.code === "BLOCK_CHANGED") return { code: "BLOCK_CHANGED" };
      throw err;
    } finally {
      await session.endSession();
    }
  }
  // 2. Release the night (handed to a connected calendar's booking if one still covers it).
  await inventory.releaseNights(block._id, { keep: before });
  // 3. The block now ends where the opened night began (or is gone), but only if it still ends where step 1 left it:
  //    a tap that split it again meanwhile owns the nights it took, and this older read must not stretch the block back over them.
  const asLeft = { _id: block._id, status: { $nin: TERMINAL }, checkOut: after.length ? nextDay : block.checkOut };
  if (before.length) await Booking.updateOne(asLeft, { $set: { checkOut: day, nights: before.length, updatedAt: new Date() } });
  else await Booking.updateOne(asLeft, { $set: { status: "cancelled", closedReason: "host_unblocked", closedAt: new Date(), updatedAt: new Date() } });
  return null;
}

// POST /booking/unblock-dates/:propertyId { selectedDate: "YYYY-MM-DD" } — the
// host opens ONE night. A block covering several nights is split around it:
// the nights before stay in the block, the nights after become their own
// block (one transaction), then the night is released, then the block's end
// moves. Every intermediate state keeps the night blocked in all views, so an
// interrupted request is finished by the next tap.
exports.unblockDates = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    const { propertyId } = req.params;
    const listing = await ListingProperty.findById(propertyId).select("host").lean();
    if (!listing) return fail(res, 404, "LISTING_NOT_FOUND", "Listing not found");
    if (!(authz.isListingHost(actor, listing) || authz.isAdmin(actor))) return authz.forbid(res);
    const day = nightOf((req.body || {}).selectedDate);
    if (!day) return fail(res, 400, "INVALID_DATES", "Invalid date");
    const found = await blockForNight(listing._id, day);
    // (404 either way, as before: no block of yours on that night)
    if (found.taken) return fail(res, 404, "NOT_A_BLOCK", "That night is booked, not blocked by you, so it can't be opened here.");
    if (!found.block) return fail(res, 404, "NOT_BLOCKED", "That night isn't blocked.");
    // Nights a host closed by cancelling a guest's stay stay closed; only Majestic reopens them (Airbnb's rule).
    if (found.block.blockFor && !authz.isAdmin(actor)) {
      return fail(res, 409, "HOST_CANCEL_BLOCK", "These nights were blocked when you cancelled a guest's stay, so they can't be reopened here. Contact Majestic support if this was a mistake.");
    }
    let block = found.block;
    for (let round = 0; round < 3; round++) {
      const failed = await openNight(block, day);
      if (failed && round === 2) return fail(res, 409, "BLOCK_CHANGED", "This block changed just now. Refresh the calendar and try again.");
      const still = await blockForNight(listing._id, day);
      if (!still.block) return res.json({ success: true, opened: day.toISOString().slice(0, 10) });
      block = still.block;
    }
    return fail(res, 409, "BLOCK_CHANGED", "This block changed just now. Refresh the calendar and try again.");
  } catch (err) {
    return handleError(res, err, "unblockDates error");
  }
};

// PUT /booking/:bookingId — admin-only, whitelisted guest details.
exports.updateBooking = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    if (!authz.isAdmin(actor)) return authz.forbid(res, "Admin access required");
    if (rejectInvalidId(res, req.params.bookingId, "bookingId")) return;
    const patch = {};
    for (const key of ["adults", "children", "infants"]) {
      if (req.body[key] !== undefined) {
        const n = nonNegInt(req.body[key], null);
        if (n === null) return fail(res, 400, "VALIDATION", `${key} must be a whole number`);
        patch[key] = n;
      }
    }
    if (patch.adults !== undefined || patch.children !== undefined) {
      const current = await Booking.findById(req.params.bookingId).select("adults children").lean();
      if (!current) return fail(res, 404, "BOOKING_NOT_FOUND", "Booking not found");
      patch.guests = (patch.adults ?? current.adults ?? 0) + (patch.children ?? current.children ?? 0);
    }
    if (req.body.guestData !== undefined) {
      patch.guestData = sanitizeGuestData(req.body.guestData);
      const travellerProblem = guestDataProblem(patch.guestData);
      if (travellerProblem) return fail(res, 422, "CONTACT_INFO_NOT_ALLOWED", travellerProblem, { fields: ["guestData"] });
    }
    if (typeof req.body.flag === "boolean") patch.flag = req.body.flag;
    patch.updatedAt = new Date();
    const booking = await Booking.findByIdAndUpdate(req.params.bookingId, { $set: patch }, { new: true });
    if (!booking) return fail(res, 404, "BOOKING_NOT_FOUND", "Booking not found");
    return res.status(200).json({ success: true, data: booking });
  } catch (err) {
    return handleError(res, err, "updateBooking error");
  }
};

// DELETE /booking/:bookingId — admin-only; paid bookings must be refunded first.
exports.deleteBooking = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    if (!authz.isAdmin(actor)) return authz.forbid(res, "Admin access required");
    if (rejectInvalidId(res, req.params.bookingId, "bookingId")) return;
    const booking = await Booking.findById(req.params.bookingId);
    if (!booking) return fail(res, 404, "BOOKING_NOT_FOUND", "Booking not found");
    if (refuseImported(res, booking)) return;
    if (booking.paymentStatus === "paid" && booking.action === "user") {
      return fail(res, 409, "PAID_BOOKING", "Refund/cancel the booking before deleting it");
    }
    // money taken but not marked paid (queued for review), or a checkout still
    // open: deleting would leave that money without a booking
    if (await Payment.exists({ bookingId: booking._id, status: { $in: ["created", "paid", "refund initiated"] } })) {
      return fail(res, 409, "PAYMENT_ON_BOOKING", "This booking has a payment in progress or money taken. Cancel it instead (any refund owed is then made); it can be deleted once nothing is pending.");
    }
    await Booking.deleteOne({ _id: booking._id });
    await inventory.releaseNights(booking._id);
    return res.status(200).json({ success: true, message: "Booking deleted successfully" });
  } catch (err) {
    return handleError(res, err, "deleteBooking error");
  }
};

// PATCH /booking/modal-close — guest dismissed the payment modal. No-op on
// the record (it never changed anything), kept for client compatibility.
exports.updateCloseModal = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    const booking = await loadBooking(res, req.body.bookingId, "");
    if (!booking) return;
    if (!(authz.isBookingGuest(actor, booking) || authz.isAdmin(actor))) return authz.forbid(res);
    return res.json({ success: true, data: bookingForActor(booking, actor) });
  } catch (err) {
    return handleError(res, err, "updateCloseModal error");
  }
};

// GET /booking/:bookingId — guest, host or admin of that booking.
exports.getBookingById = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    const booking = await loadBooking(res, req.params.bookingId);
    if (!booking) return;
    if (!(authz.isBookingGuest(actor, booking) || authz.isBookingHost(actor, booking) || authz.isAdmin(actor))) {
      return authz.forbid(res);
    }
    return res.status(200).json({ success: true, data: bookingForActor(booking, actor) });
  } catch (err) {
    return handleError(res, err, "getBookingById error");
  }
};

// GET /booking/cron/notify-sweep — Vercel cron (daily) and any external
// clock: sends the booking e-mails that never (fully) went out. Idempotent.
exports.notifySweep = async (req, res) => {
  try {
    // also the daily backstop for booking upkeep (the 15-min calendar clock runs it too)
    const maintenance = await require("../services/bookingMaintenance").run();
    const summary = await notify.sweepUnsent();
    // a mail still undelivered fails the run, so the scheduler records it (the next run retries)
    return res.status(summary.failed ? 500 : 200).json({ success: !summary.failed, summary, maintenance });
  } catch (err) {
    return handleError(res, err, "notifySweep error");
  }
};

// GET /booking/admin/attention — the operational queue (admin only).
exports.listAttention = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    if (!authz.isAdmin(actor)) return authz.forbid(res, "Admin access required");
    const items = await attention.list();
    return res.status(200).json({ success: true, count: items.length, data: items });
  } catch (err) {
    return handleError(res, err, "listAttention error");
  }
};

// PATCH /booking/admin/attention/resolve { bookingId, resolution: "keep" | "dismiss" }
// "keep" re-secures the nights and restores the paid status; "dismiss" only
// clears the flag (the admin acted otherwise, e.g. refunded via admin cancel).
exports.resolveAttention = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    if (!authz.isAdmin(actor)) return authz.forbid(res, "Admin access required");
    const booking = await loadBooking(res, req.body.bookingId, "propertyId");
    if (!booking) return;
    // Refunds owed (services/refunds.js): try again now, or record that the
    // admin settled it another way (audited; stops the retries).
    if (["refund_retry", "refund_settled"].includes(req.body.resolution)) {
      const owed = await Payment.find({ bookingId: booking._id, "refundDue.status": "owed" }).select("_id").lean();
      if (!owed.length) {
        const sent = await Payment.exists({ bookingId: booking._id, "refundDue.status": "pending" });
        return sent
          ? fail(res, 409, "REFUND_ALREADY_SENT", "This refund was already sent; the bank hasn't confirmed it yet. Check it in the Razorpay dashboard (nothing to retry or record here).")
          : fail(res, 409, "NO_REFUND_OWED", "This booking has no refund owed");
      }
      const note = typeof req.body.note === "string" ? req.body.note.trim().slice(0, 300) : "";
      if (req.body.resolution === "refund_settled" && !note) return fail(res, 400, "VALIDATION", "Say how the refund was settled (note)");
      const out = [];
      for (const p of owed) {
        if (req.body.resolution === "refund_retry") {
          const r = await refunds.settle(p._id);
          await adminAudit.record(req, "refund.retried", { targetType: "Payment", targetId: p._id }, { bookingId: String(booking._id), result: r && r.status });
          out.push(r);
        } else {
          const done = await refunds.dismiss(p._id, { by: actor.id, note });
          // an attempt was running: marking it settled now could pay the guest twice
          if (done && done.busy) return fail(res, 409, "REFUND_IN_PROGRESS", "A refund attempt is running right now. Try again in a minute.");
          if (done && done.status === "dismissed") await adminAudit.record(req, "refund.settled_manually", { targetType: "Payment", targetId: p._id }, { bookingId: String(booking._id), note });
          out.push(done);
        }
      }
      return res.status(200).json({ success: true, refunds: out.map(publicRefund) });
    }
    if (!["keep", "dismiss"].includes(req.body.resolution)) {
      return fail(res, 400, "VALIDATION", 'resolution must be "keep", "dismiss", "refund_retry" or "refund_settled"');
    }
    const manualListing = !!(booking.propertyId && booking.propertyId.bookingType && booking.propertyId.bookingType.manual);
    // SyncGuard: "keep" that (re-)secures nights commits a guest like a
    // payment does — the listing's OTA calendars are re-read first (money-
    // moment window), so a night an OTA sold since the last read is caught.
    // ("keep" of an ota_conflict changes no night: the booking already holds them.)
    if (req.body.resolution === "keep" && booking.needsAttention && booking.needsAttention !== "ota_conflict") {
      const listingId = booking.propertyId && booking.propertyId._id ? booking.propertyId._id : booking.propertyId;
      const verified = await calendarSync.ensureVerified(listingId, { context: "admin_modify", checkOut: booking.checkOut });
      if (!verified.ok) return fail(res, 409, verified.code, verified.code === "BEYOND_SYNC_HORIZON" ? "These dates are beyond the two years the listing's booking sites are checked for." : "The listing's connected booking sites could not be re-checked just now. Try again in a few minutes.", { channels: verified.channels });
    }
    const result = await attention.resolve({ booking, resolution: req.body.resolution, manualListing, actorId: actor.id });
    if (!result.ok) {
      if (result.code === "CHANGED") return fail(res, 409, "BOOKING_CHANGED", "This booking changed meanwhile (it was closed or already resolved). Refresh to see where it stands.");
      return fail(res, result.code === "DATES_UNAVAILABLE" ? 409 : 400, result.code, result.code === "DATES_UNAVAILABLE" ? "The nights are still taken by another booking" : "Invalid resolution");
    }
    const fresh = await Booking.findById(booking._id).populate(POPULATE);
    if (result.resolution === "keep") {
      // The booking now stands as a normally paid one: send the post-payment
      // e-mails it never got (once); the usual instant/host flow then applies.
      const sent = await sendPaidNotifications(fresh);
      if (sent.error) console.error("resolveAttention: notifications failed", sent.error);
    }
    return res.status(200).json({ success: true, data: fresh, ...result });
  } catch (err) {
    return handleError(res, err, "resolveAttention error");
  }
};

module.exports.validateStay = validateStay;
module.exports.MAX_BOOKING_NIGHTS = MAX_BOOKING_NIGHTS;
