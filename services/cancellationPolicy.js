// The published cancellation policy (user.website /cancellation-policy and the
// guest's cancel screen), the one place its cutoffs live:
//   flexible: full refund when cancelled at least 24 hours before check-in
//   moderate: full refund when cancelled at least 7 days before check-in
//   strict:   no refund
// "Check-in" is the stay's first night at the listing's check-in hour, India
// time (UTC+5:30, no daylight saving). A stay's first night is the UTC calendar
// day of its checkIn (services/inventory.js), the same calendar day in IST.
//
// A booking request (request-to-book listing, paid, waiting for the host) gets
// a response deadline: 24 hours after payment, never after check-in, never
// less than 1 hour. The host is reminded 12 hours before it (half-way through
// a shorter window).
const { utcDay } = require("./inventory");

const HOUR_MS = 3_600_000;
const IST_OFFSET_MS = 330 * 60_000;
const DEFAULT_CHECKIN_HOUR = 11; // what the cancel screen assumed for a listing without one
const REFUND_WINDOW_MS = { flexible: 24 * HOUR_MS, moderate: 7 * 24 * HOUR_MS };
const REQUEST_RESPONSE_MS = 24 * HOUR_MS;
const REQUEST_MIN_MS = HOUR_MS;
const REMINDER_LEAD_MS = 12 * HOUR_MS;

// Listings store the hour as a string ("14"); minutes, if any, are ignored.
function readHour(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const n = Number(String(value).trim().split(":")[0]);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
}

// The hour the guest booked under (booking-time snapshot) wins over a later edit.
function checkInHour(booking, listing) {
  const snap = booking && booking.listingSnapshot;
  const fromSnap = readHour(snap && snap.checkinTime);
  if (fromSnap !== null) return fromSnap;
  const fromListing = readHour(listing && listing.checkinTime);
  return fromListing !== null ? fromListing : DEFAULT_CHECKIN_HOUR;
}

function checkInMoment(booking, listing) {
  const day = utcDay(booking && booking.checkIn);
  if (!day) return null;
  return new Date(day.getTime() + checkInHour(booking, listing) * HOUR_MS - IST_OFFSET_MS);
}

// Last moment a guest cancellation of a confirmed stay is refunded in full, or null (no refund).
function refundDeadline(booking, listing) {
  const window = REFUND_WINDOW_MS[booking && booking.cancellationPolicy];
  const checkIn = window ? checkInMoment(booking, listing) : null;
  return checkIn ? new Date(checkIn.getTime() - window) : null;
}

function isRefundable(booking, listing, now = new Date()) {
  const deadline = refundDeadline(booking, listing);
  return !!deadline && now.getTime() <= deadline.getTime();
}

function requestDeadline(booking, listing, paidAt = new Date()) {
  const paid = paidAt.getTime();
  let t = paid + REQUEST_RESPONSE_MS;
  const checkIn = checkInMoment(booking, listing);
  if (checkIn) t = Math.min(t, checkIn.getTime());
  return new Date(Math.max(t, paid + REQUEST_MIN_MS));
}

function requestReminderAt(paidAt, deadline) {
  const span = deadline.getTime() - paidAt.getTime();
  return new Date(deadline.getTime() - Math.min(REMINDER_LEAD_MS, span / 2));
}

module.exports = { checkInMoment, refundDeadline, isRefundable, requestDeadline, requestReminderAt, REQUEST_RESPONSE_MS };
