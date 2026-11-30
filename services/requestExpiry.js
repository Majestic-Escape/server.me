// Booking requests the host does not answer in time (owner rules 2026-11-30):
// at requestExpiresAt the request closes (only if it is still pending — the
// host accepting, the guest withdrawing and the expiry change the same status
// conditionally, so exactly one of them takes effect), its nights are freed
// and the guest is refunded in full. The host is reminded once before that.
//
// Only requests that carry a deadline are expired: requests paid before
// deadlines existed are left to a human (no live refund without one).
const Booking = require("../models/Booking");
const notify = require("./bookingNotifications");
const refunds = require("./refunds");
const { closeBooking } = require("./bookingClosure");

const POPULATE = "userId hostId propertyId payment";

async function expireOne(bookingId, { now = new Date() } = {}) {
  const booking = await Booking.findById(bookingId).populate(POPULATE);
  // a request an admin is reviewing (services/attention.js) is theirs to settle, never expired
  if (!booking || booking.status !== "pending" || booking.paymentStatus !== "paid" || booking.needsAttention || !booking.requestExpiresAt || booking.requestExpiresAt > now) return { skipped: true };
  const closed = await closeBooking({ booking, nextStatus: "cancelled", closedReason: "request_expired", refund: true, by: "system", now, filter: { requestExpiresAt: { $lte: now }, needsAttention: null } });
  if (!closed.ok) return { skipped: true };
  const fresh = await Booking.findById(closed.booking._id).populate(POPULATE);
  try {
    await notify.notifyRequestExpired(fresh, { refund: closed.refund, paid: true, unclear: closed.refundUnclear });
    if (closed.refund) await refunds.noteTold(closed.paymentRowId, closed.refund.status);
    await Booking.updateOne({ _id: fresh._id }, { $set: { "notifications.closedAt": new Date() } });
  } catch (err) {
    // booking maintenance sends the undelivered ones later (bookingClosure.retryClosureMails)
    console.error("[request-expiry] notifications failed", String(bookingId), err.message);
  }
  return { expired: true, refund: closed.refund };
}

async function expireDue({ now = new Date(), budgetMs = 15_000, limit = 25 } = {}) {
  const stopAt = Date.now() + budgetMs;
  const due = await Booking.find({ status: "pending", paymentStatus: "paid", needsAttention: null, requestExpiresAt: { $lte: now } }).sort({ requestExpiresAt: 1 }).limit(limit).select("_id").lean();
  const out = { due: due.length, expired: 0 };
  for (const { _id } of due) {
    if (Date.now() > stopAt) break;
    if ((await expireOne(_id, { now })).expired) out.expired += 1;
  }
  return out;
}

async function remindDue({ now = new Date(), limit = 25, stopAt = Infinity } = {}) {
  const due = await Booking.find({
    status: "pending",
    paymentStatus: "paid",
    needsAttention: null,
    requestRemindAt: { $lte: now },
    requestExpiresAt: { $gt: now },
    "notifications.requestReminderAt": null,
  })
    .limit(limit)
    .select("_id")
    .lean();
  let reminded = 0;
  for (const { _id } of due) {
    if (Date.now() > stopAt) break;
    // claim first: one reminder whatever the clocks do
    const claimed = await Booking.findOneAndUpdate({ _id, status: "pending", "notifications.requestReminderAt": null }, { $set: { "notifications.requestReminderAt": now } }, { new: true }).populate(POPULATE);
    if (!claimed) continue;
    try {
      await notify.notifyRequestReminder(claimed);
      reminded += 1;
    } catch (err) {
      console.error("[request-expiry] reminder failed", String(_id), err.message);
      await Booking.updateOne({ _id }, { $set: { "notifications.requestReminderAt": null } });
    }
  }
  return { reminded };
}

module.exports = { expireOne, expireDue, remindDue };
