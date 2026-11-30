// Operational attention queue (Batch S.1).
//
// A booking lands here when money has been captured but the booking cannot
// be honoured as-is:
//   inventory_conflict — the unpaid hold was lost before the payment
//                        completed and the nights are now someone else's;
//   amount_mismatch    — the gateway captured an amount that is not the
//                        server quote for the stay (only possible for
//                        orders opened by the pre-S backend);
//   ota_conflict       — SyncGuard imported an OTA booking for nights this
//                        paid Majestic booking already holds (the OTA sold
//                        them before it had our feed): a real double booking
//                        that only a human can resolve (docs/syncguard.md §3).
// Flagging is exactly-once (conditional claim on notifications.attentionAt),
// so callback + webhook + retries produce one alert. The alert reuses the
// plain notification mail (utils/sendEmail.js#sendHostNotification) and goes to OPS_ALERT_EMAIL (falls
// back to ADMIN_EMAIL). Nothing here refunds, cancels or rebooks: an admin
// resolves the item (see resolve()).
const Booking = require("../models/Booking");
const emailer = require("../utils/sendEmail");
const inventory = require("./inventory");
const Payment = require("../models/Payment");
const cancellationPolicy = require("./cancellationPolicy");

const BookingNight = require("../models/BookingNight");
const TERMINAL = ["rejected", "cancelled"];

const REASONS = new Set(["inventory_conflict", "amount_mismatch", "ota_conflict"]);

const alertEmails = () =>
  String(process.env.OPS_ALERT_EMAIL || process.env.ADMIN_EMAIL || "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);

function describe(bookingId, reason, details) {
  const base = `Booking ${bookingId} needs attention (${reason}).`;
  if (reason === "inventory_conflict") {
    return `${base} The guest has paid but the requested nights were taken by another booking before the payment completed. Decide: refund via admin cancel, or free the other booking and resolve with "keep". Order ${details.orderId || "-"}, payment ${details.paymentId || "-"}.`;
  }
  if (reason === "amount_mismatch") {
    return `${base} The gateway captured ${details.capturedPaise} paise but the server quote is ${details.expectedPaise} paise (order ${details.orderId || "-"}, payment ${details.paymentId || "-"}). The booking is NOT confirmed. Decide: refund via admin cancel, or resolve with "keep" to accept the captured amount.`;
  }
  if (reason === "ota_conflict") {
    return `${base} An external calendar (${details.channel || "OTA"}) now reports a booking on nights this paid Majestic booking already holds (${(details.nights || []).join(", ") || "-"}). The guest of one platform has to be moved: contact the host. Resolve with "keep" once the Majestic booking stands, or cancel it from its row to refund.`;
  }
  return base;
}

// Flags the booking once and sends the alert once. Returns
// { flagged: true|false, alerted: true|false }.
async function flag(bookingId, reason, details = {}) {
  if (!REASONS.has(reason)) throw new Error(`unknown attention reason ${reason}`);
  const now = new Date();
  const claimed = await Booking.findOneAndUpdate(
    { _id: bookingId, "notifications.attentionAt": null },
    {
      $set: {
        needsAttention: reason,
        attentionDetails: { ...details, reason, at: now },
        attentionResolvedAt: null,
        attentionResolution: null,
        "notifications.attentionAt": now,
      },
    },
    { new: true },
  );
  if (!claimed) return { flagged: false, alerted: false };
  console.error("[attention] booking flagged", { bookingId: String(bookingId), reason, ...details });
  const message = describe(String(bookingId), reason, details);
  try {
    const subject = `Action needed: booking ${bookingId} needs attention (${reason.replace(/_/g, " ")})`;
    await Promise.all(alertEmails().map((email) => emailer.sendHostNotification(email, "Admin", message, { subject, tag: "Action needed" })));
    return { flagged: true, alerted: alertEmails().length > 0 };
  } catch (err) {
    // The queue entry stays (needsAttention is set); release the claim so a
    // later duplicate event (webhook redelivery) retries the e-mail.
    console.error("[attention] alert e-mail failed; will retry on next event", err.message);
    await Booking.updateOne({ _id: bookingId }, { $set: { "notifications.attentionAt": null } });
    return { flagged: true, alerted: false };
  }
}

// A queued booking whose alert could not be sent (claim released) gets the
// alert re-sent on the next delivery of the same payment event.
async function retryAlert(booking) {
  if (!booking || !booking.needsAttention) return { flagged: false, alerted: false };
  if (booking.notifications && booking.notifications.attentionAt) return { flagged: false, alerted: false };
  const details = booking.attentionDetails && typeof booking.attentionDetails === "object" ? { ...booking.attentionDetails } : {};
  delete details.reason;
  delete details.at;
  return flag(booking._id, booking.needsAttention, details);
}

// Open queue, oldest first: flagged bookings, then bookings with a refund
// still owed (services/refunds.js) — each item carries its owed refunds in
// `refundOwed`, so nothing owed is out of sight until it is settled.
async function list() {
  const POP = "userId hostId propertyId payment";
  const flagged = await Booking.find({ needsAttention: { $type: "string" } }).sort({ "notifications.attentionAt": 1 }).populate(POP).lean();
  // owed, or accepted by Razorpay but unconfirmed by the bank for a week
  const owed = await Payment.find({ $or: [{ "refundDue.status": "owed" }, { "refundDue.status": "pending", refundedAt: { $lte: new Date(Date.now() - 7 * 24 * 3600_000) } }] })
    .sort({ "refundDue.owedAt": 1 })
    .select("bookingId paymentId amount refundDue refundedAt")
    .lean();
  const seen = new Set(flagged.map((b) => String(b._id)));
  const extraIds = [...new Set(owed.map((p) => String(p.bookingId)))].filter((id) => !seen.has(id));
  const extra = extraIds.length ? await Booking.find({ _id: { $in: extraIds } }).populate(POP).lean() : [];
  const byBooking = new Map();
  for (const p of owed) {
    const k = String(p.bookingId);
    if (!byBooking.has(k)) byBooking.set(k, []);
    byBooking.get(k).push({ paymentRowId: p._id, paymentId: p.paymentId, amountPaise: p.refundDue.amountPaise, reason: p.refundDue.reason, status: p.refundDue.status, attempts: p.refundDue.attempts || 0, lastError: p.refundDue.status === "pending" ? "accepted by Razorpay, not confirmed by the bank for a week" : p.refundDue.lastError || null, owedAt: p.refundDue.owedAt, nextAttemptAt: p.refundDue.nextAttemptAt || null });
  }
  const order = new Map(extraIds.map((id, i) => [id, i]));
  extra.sort((a, b) => order.get(String(a._id)) - order.get(String(b._id)));
  return [...flagged, ...extra].map((b) => (byBooking.has(String(b._id)) ? { ...b, refundOwed: byBooking.get(String(b._id)) } : b));
}

// Admin resolution. "keep": the booking stands — re-secure the nights
// permanently (fails with DATES_UNAVAILABLE if they are still taken) and
// restore the post-payment status; "dismiss": the admin handled it another
// way (e.g. refunded through admin cancel) and only the flag is cleared.
async function resolve({ booking, resolution, manualListing, actorId }) {
  if (!booking.needsAttention) return { ok: true, alreadyClear: true };
  // Resolving re-arms the queue (notifications.attentionAt back to null):
  // a NEW problem with this booking later — another OTA selling its nights,
  // say — must reach the admin again. The exactly-once claim still holds per
  // problem (callback + webhook + retries of one payment, one conflict).
  if (resolution === "keep" && booking.needsAttention === "ota_conflict") {
    // The Majestic booking already holds its nights and its status is
    // whatever the normal flow made it — keeping it only clears the flag.
    const kept = await Booking.updateOne(
      { _id: booking._id, needsAttention: "ota_conflict", status: { $nin: TERMINAL } },
      { $set: { needsAttention: null, attentionResolvedAt: new Date(), attentionResolution: `keep by ${actorId}`, "notifications.attentionAt": null, updatedAt: new Date() } },
    );
    if (kept.modifiedCount !== 1) return { ok: false, code: "CHANGED" };
    return { ok: true, resolution: "keep", flagOnly: true };
  }
  if (resolution === "keep") {
    const nights = inventory.nightsBetween(booking.checkIn, booking.checkOut);
    // SyncGuard: an OTA booking now covering any of these nights means "keep"
    // would confirm a double booking — refuse; cancel (refund) instead.
    const listingId = booking.propertyId && booking.propertyId._id ? booking.propertyId._id : booking.propertyId; // may be populated
    const imported = await inventory.importedOverlap(listingId, nights, booking._id);
    if (imported) return { ok: false, code: "DATES_UNAVAILABLE", conflicts: [{ bookingId: imported._id, kind: "ical" }] };
    // Nothing becomes permanent until every night is ours: its lapsed holds are
    // renewed (so no other checkout reclaims them meanwhile), the nights it lost
    // are taken back, and only then are all of them made permanent. A failed
    // keep leaves only holds behind, which lapse on their own.
    await BookingNight.updateMany({ bookingId: booking._id, expiresAt: { $ne: null } }, { $set: { expiresAt: inventory.holdExpiry() } });
    const mine = new Set((await BookingNight.find({ bookingId: booking._id, date: { $in: nights } }).select("date").lean()).map((r) => r.date.getTime()));
    const missing = nights.filter((n) => !mine.has(n.getTime()));
    if (missing.length) {
      const reserved = await inventory.reserveNights({ propertyId: listingId, nights: missing, bookingId: booking._id });
      if (!reserved.ok) return { ok: false, code: "DATES_UNAVAILABLE", conflicts: reserved.conflicts };
    }
    if ((await inventory.finalizeNights({ bookingId: booking._id, nights })) < nights.length) return { ok: false, code: "DATES_UNAVAILABLE" };
    // a request kept for the host gets a fresh answer deadline (services/requestExpiry.js)
    const now = new Date();
    const deadline = manualListing ? cancellationPolicy.requestDeadline(booking, booking.propertyId, now) : null;
    // only the open, still-flagged booking this decision was made on
    const kept = await Booking.updateOne(
      { _id: booking._id, needsAttention: booking.needsAttention, status: { $nin: TERMINAL } },
      {
        $set: {
          paymentStatus: "paid",
          status: manualListing ? "pending" : "confirmed",
          holdExpiresAt: null,
          ...(deadline ? { requestExpiresAt: deadline, requestRemindAt: cancellationPolicy.requestReminderAt(now, deadline), "notifications.requestReminderAt": null } : {}),
          needsAttention: null,
          attentionResolvedAt: new Date(),
          attentionResolution: `keep by ${actorId}`,
          "notifications.attentionAt": null,
          updatedAt: new Date(),
        },
      },
    );
    if (kept.modifiedCount !== 1) {
      // closed or resolved meanwhile: the nights just secured are not this booking's to keep
      await inventory.releaseNights(booking._id);
      return { ok: false, code: "CHANGED" };
    }
    return { ok: true, resolution: "keep" };
  }
  if (resolution === "dismiss") {
    // A request whose answer deadline passed while it was under review gets a
    // fresh one: the host never had the time (services/requestExpiry.js).
    const now = new Date();
    const rearm = manualListing && booking.status === "pending" && booking.paymentStatus === "paid" && booking.requestExpiresAt && new Date(booking.requestExpiresAt).getTime() <= now.getTime() + 3600_000;
    const deadline = rearm ? cancellationPolicy.requestDeadline(booking, booking.propertyId, now) : null;
    const done = await Booking.updateOne(
      { _id: booking._id, needsAttention: booking.needsAttention },
      {
        $set: {
          needsAttention: null,
          attentionResolvedAt: now,
          attentionResolution: `dismiss by ${actorId}`,
          "notifications.attentionAt": null,
          updatedAt: now,
          ...(deadline ? { requestExpiresAt: deadline, requestRemindAt: cancellationPolicy.requestReminderAt(now, deadline), "notifications.requestReminderAt": null } : {}),
        },
      },
    );
    if (done.modifiedCount !== 1) return { ok: false, code: "CHANGED" };
    return { ok: true, resolution: "dismiss" };
  }
  return { ok: false, code: "VALIDATION" };
}

const istTime = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) + " IST" : "soon");

// A refund attempt failed at the gateway (e.g. "Your account does not have
// enough balance to carry out the refund operation"). The booking stays
// closed and the refund stays owed (services/refunds.js retries it on its
// own), but it must never be silent. Logs and alerts ops; never throws.
async function refundFailed({ bookingId, paymentId, amountPaise, reason, gateway, retryAt }) {
  const description = (gateway && (gateway.description || gateway.message)) || String(gateway || "unknown error");
  console.error("[refund] FAILED at the gateway", { bookingId: String(bookingId), paymentId, amountPaise, reason, gateway: description });
  const retry = retryAt ? `it is retried automatically (next try about ${istTime(retryAt)})` : "automatic retries have stopped, so a person must settle it";
  const message =
    `Refund failed for booking ${bookingId} (payment ${paymentId || "-"}, ₹${(Number(amountPaise) || 0) / 100}). ` +
    `Razorpay said: "${description}". The booking stays closed and the refund is recorded as owed: ${retry}, ` +
    `and it stays in the admin "Needs attention" list until it goes through.\n\n` +
    `If it keeps failing, fix the cause (for an insufficient balance: add funds in the Razorpay dashboard or ask Razorpay ` +
    `to allow refunds against future settlements); the next retry then completes it. If you refund the guest another way, ` +
    `mark it settled from the admin bookings page so the retries stop.`;
  const to = alertEmails();
  if (!to.length) {
    console.error("[refund] CRITICAL no OPS_ALERT_EMAIL / ADMIN_EMAIL configured: nobody was told", { bookingId: String(bookingId) });
    return;
  }
  try {
    const subject = `Action needed: refund failed for booking ${bookingId}`;
    await Promise.all(to.map((email) => emailer.sendHostNotification(email, "Admin", message, { subject, tag: "Action needed" })));
  } catch (err) {
    console.error("[refund] alert e-mail failed", err.message);
  }
}

// Refunds owed for more than a day: one reminder listing them all (at most
// daily, see services/refunds.js#sweep). Returns false if the mail failed.
async function refundsStillOwed(items) {
  if (!items.length) return true;
  const to = alertEmails();
  if (!to.length) {
    console.error("[refund] CRITICAL refunds unresolved but no OPS_ALERT_EMAIL / ADMIN_EMAIL configured", { count: items.length });
    return false;
  }
  const lines = items.map((i) =>
    i.status === "pending"
      ? `Booking ${i.bookingId}: ₹${(Number(i.amountPaise) || 0) / 100} (${i.reason || "refund"}): accepted by Razorpay but not confirmed by the bank for over a week; check it in the Razorpay dashboard.`
      : `Booking ${i.bookingId}: ₹${(Number(i.amountPaise) || 0) / 100} (${i.reason || "refund"}), owed since ${istTime(i.owedAt)}, ${i.attempts || 0} failed attempt(s)${i.lastError ? `, last error: ${i.lastError}` : ""}.`,
  );
  const message = `${items.length} refund(s) to guests are still not complete. Owed ones keep being retried automatically (unless the bank returned them three times).\n\n${lines.join("\n")}\n\nFix the cause in the Razorpay dashboard (usually the balance), or mark a refund settled from the admin bookings page if you paid it another way.`;
  try {
    const subject = `Action needed: ${items.length} refund(s) still owed`;
    await Promise.all(to.map((email) => emailer.sendHostNotification(email, "Admin", message, { subject, tag: "Action needed" })));
    return true;
  } catch (err) {
    console.error("[refund] reminder e-mail failed", err.message);
    return false;
  }
}

// A captured payment the webhook could not record (it does not match its
// order, or the order is in a state that cannot take it): never silent.
async function paymentRefused({ orderId, paymentId, amountPaise, code, message }) {
  const to = alertEmails();
  const text = `Razorpay reported payment ${paymentId || "-"} (₹${(Number(amountPaise) || 0) / 100}) for order ${orderId}, but it could not be recorded: ${code} (${message}). Check this payment in the Razorpay dashboard; if money was taken for nothing, refund it there.`;
  if (!to.length) {
    console.error("[payments] CRITICAL payment refused and no OPS_ALERT_EMAIL / ADMIN_EMAIL configured", { orderId, paymentId, code });
    return;
  }
  try {
    await Promise.all(to.map((email) => emailer.sendHostNotification(email, "Admin", text, { subject: `Action needed: payment ${paymentId || ""} could not be recorded`, tag: "Action needed" })));
  } catch (err) {
    console.error("[payments] refused-payment alert failed", err.message);
  }
}

// A guest tried to pay for a stay above Razorpay's per-payment cap: it cannot be paid
// online, so the team gets the lead (guest contact, stay, total) to arrange it another
// way. At most once a day per guest and listing: retries never flood the shared mail quota.
async function overPaymentLimit({ booking, user, amountPaise, now = new Date() }) {
  const to = alertEmails();
  if (!to.length) {
    console.error("[payments] CRITICAL stay above the payment limit and no OPS_ALERT_EMAIL / ADMIN_EMAIL configured", { bookingId: String(booking._id) });
    return;
  }
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  if (await Booking.exists({ userId: booking.userId, propertyId: booking.propertyId, "notifications.overLimitAlertAt": { $gte: since } })) return;
  await Booking.updateOne({ _id: booking._id }, { $set: { "notifications.overLimitAlertAt": now } });
  const listing = await require("../models/ListingProperty").findById(booking.propertyId).select("title").lean();
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  const nights = Math.round((new Date(booking.checkOut) - new Date(booking.checkIn)) / (24 * 60 * 60 * 1000));
  const amount = `₹${((Number(amountPaise) || 0) / 100).toLocaleString("en-IN")}`;
  const name = [user && user.firstName, user && user.lastName].filter(Boolean).join(" ") || "-";
  const message =
    `A guest tried to book a stay that costs more than Razorpay takes in one payment, so they could not pay online.\n\n` +
    `Guest: ${name}, ${(user && user.email) || "-"}, ${(user && user.phoneNumber) || "-"}\n` +
    `Stay: ${(listing && listing.title) || "listing"} (${booking.propertyId}), ${day(booking.checkIn)} to ${day(booking.checkOut)}, ${nights} nights, ${booking.guests || "-"} guests${booking.infants ? ` + ${booking.infants} infant(s)` : ""}\n` +
    `Total: ${amount}\n\n` +
    `The guest was told our team will contact them. Arrange the booking another way, or ask Razorpay to raise the per-payment limit so stays like this can be paid online. The nights were not held.`;
  try {
    const subject = `Action needed: booking request above the online payment limit (${amount})`;
    await Promise.all(to.map((email) => emailer.sendHostNotification(email, "Admin", message, { subject, tag: "Action needed" })));
  } catch (err) {
    console.error("[payments] over-limit alert e-mail failed", err.message);
  }
}

// Razorpay refused to create an order for any other reason (keys, account, outage): guests
// are told to try again, but a checkout that keeps failing must never go unnoticed.
// At most one alert an hour across all bookings, so an outage does not flood the inbox.
async function orderFailed({ booking, amountPaise, error, now = new Date() }) {
  const to = alertEmails();
  if (!to.length) return;
  const since = new Date(now.getTime() - 60 * 60 * 1000);
  if (await Booking.exists({ "notifications.orderFailedAlertAt": { $gte: since } })) return;
  await Booking.updateOne({ _id: booking._id }, { $set: { "notifications.orderFailedAlertAt": now } });
  const message =
    `A guest could not start a payment: Razorpay refused to create the order for booking ${booking._id} ` +
    `(₹${((Number(amountPaise) || 0) / 100).toLocaleString("en-IN")}). Razorpay said: "${error}".\n\n` +
    `The guest was asked to try again. If this keeps happening, nobody can pay: check the Razorpay dashboard ` +
    `(account status, API keys) and the server logs ("[payments] Razorpay refused the order"). ` +
    `This alert is sent at most once an hour.`;
  try {
    await Promise.all(to.map((email) => emailer.sendHostNotification(email, "Admin", message, { subject: "Action needed: a guest could not start a payment", tag: "Action needed" })));
  } catch (err) {
    console.error("[payments] order-failed alert e-mail failed", err.message);
  }
}

module.exports = { flag, retryAlert, list, resolve, alertEmails, refundFailed, refundsStillOwed, paymentRefused, overPaymentLimit, orderFailed, REASONS };
