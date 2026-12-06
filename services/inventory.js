// Race-safe night inventory on top of models/BookingNight.
//
// Night keys: the UTC calendar day of every instant from checkIn (inclusive)
// to checkOut (exclusive), which is exactly how services/blockedDates.js and
// /booking/check-dates have always enumerated occupied dates (traveler
// bookings arrive as UTC-midnight instants, host blocks as 18:30Z instants —
// both map to the same days the calendar shows). Adjacent stays therefore
// never share a night.
//
// Invariants (enforced by the unique index on (propertyId, date)):
//  - one owner per property-night, whatever the request timing;
//  - an unpaid hold has `expiresAt`; it is reclaimable the moment
//    `expiresAt <= now` (decided here, never by Mongo TTL);
//  - a paid booking / host block / iCal import has `expiresAt: null`.
//
// A crash between "nights inserted" and "booking saved" leaves only
// expiring holds behind, never a permanent block.
const mongoose = require("mongoose");
const BookingNight = require("../models/BookingNight");
const Booking = require("../models/Booking");

const DAY_MS = 86_400_000;
// Product behaviour (docs §12): a checkout holds its nights for this long.
// The 30-minute default is subject to owner approval; a hold cannot be
// disabled because atomic availability depends on it.
const HOLD_MINUTES = Number(process.env.BOOKING_HOLD_MINUTES) || 30;

function utcDay(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

// Array of UTC-midnight Dates, one per night, or [] when the range is empty.
function nightsBetween(checkIn, checkOut) {
  const start = utcDay(checkIn);
  const end = utcDay(checkOut);
  if (!start || !end || end <= start) return [];
  const nights = [];
  for (let t = start.getTime(); t < end.getTime(); t += DAY_MS) {
    nights.push(new Date(t));
  }
  return nights;
}

function holdExpiry(now = new Date()) {
  return new Date(now.getTime() + HOLD_MINUTES * 60_000);
}

function isDuplicateKeyError(err) {
  return (
    err &&
    (err.code === 11000 ||
      (Array.isArray(err.writeErrors) &&
        err.writeErrors.some((w) => w.code === 11000)))
  );
}

// Tries to take every night in `nights` for `bookingId`.
//   kind: "booking" (hold, expires) | "block" | "ical" (permanent)
// Returns { ok: true } or { ok: false, conflicts: [BookingNight rows] }.
// On conflict nothing of ours is left behind.
// permanent: insert without an expiry (a booking that is already paid, e.g.
// an admin date move) so no window exists in which it looks like a hold.
async function reserveNights({ propertyId, nights, bookingId, kind = "booking", now = new Date(), permanent = false }) {
  if (!nights.length) return { ok: true };
  const pid = new mongoose.Types.ObjectId(propertyId);
  // 1. Expired holds on the wanted nights are dead weight: reclaim them —
  //    except rows of a booking that is already PAID (a crash between
  //    "paid" and making its nights permanent): those are a stay, not a hold.
  const expired = await BookingNight.find({ propertyId: pid, date: { $in: nights }, expiresAt: { $ne: null, $lte: now } }).select("_id bookingId").lean();
  if (expired.length) {
    const others = [...new Set(expired.map((r) => String(r.bookingId)).filter((id) => id !== String(bookingId)))];
    const paid = new Set(
      others.length ? (await Booking.find({ _id: { $in: others }, paymentStatus: "paid", status: { $nin: ["cancelled", "rejected"] } }).select("_id").lean()).map((b) => String(b._id)) : [],
    );
    const dead = expired.filter((r) => !paid.has(String(r.bookingId))).map((r) => r._id);
    if (dead.length) await BookingNight.deleteMany({ _id: { $in: dead }, expiresAt: { $ne: null, $lte: now } });
  }
  // 2. Insert our rows. `ordered: false` inserts every free night and reports
  //    the taken ones as duplicate-key errors.
  const docs = nights.map((date) => ({
    propertyId: pid,
    date,
    bookingId,
    kind,
    expiresAt: kind === "booking" && !permanent ? holdExpiry(now) : null,
  }));
  try {
    await BookingNight.insertMany(docs, { ordered: false });
    // 3'. SyncGuard (docs/syncguard.md §6): an imported OTA booking blocks its
    //     nights even when it does not own them in this ledger (a night it
    //     shares with a host block or a booking that has since been
    //     released). Every caller — Confirm, Pay (secureHold/securePermanent),
    //     admin keep / date moves — goes through here, so the check lives here.
    //     Host blocks are exempt: blocking a night someone already blocks can
    //     never double-book it.
    if (kind === "booking") {
      const imported = await importedOverlap(pid, nights, bookingId);
      if (imported) {
        await BookingNight.deleteMany({ bookingId, date: { $in: nights } });
        return { ok: false, conflicts: [{ bookingId: imported._id, propertyId: pid, kind: "ical", date: null }] };
      }
    }
    return { ok: true };
  } catch (err) {
    if (!isDuplicateKeyError(err)) {
      await BookingNight.deleteMany({ bookingId, date: { $in: nights } });
      throw err;
    }
    // 3. Compensate: give back whatever we did manage to insert (only the
    //    nights asked for: callers pass nights the booking does not hold yet).
    await BookingNight.deleteMany({ bookingId, date: { $in: nights } });
    const conflicts = await BookingNight.find({
      propertyId: pid,
      date: { $in: nights },
    }).lean();
    return { ok: false, conflicts };
  }
}

// A live imported booking (any connection, incl. rows parked for a rollback)
// whose nights intersect `nights`. Nights are UTC days: a row covers
// [utcDay(checkIn), utcDay(checkOut)), so it overlaps [first, last] iff
// checkIn < last + 1 day and checkOut ≥ first + 1 day.
//
// One exception: a possible echo that SyncGuard linked to THIS booking when
// it arrived (it collided with this booking's own nights — the OTA mirroring
// the Majestic booking back) does not stop this booking from being kept or
// moved. A genuine import, or a possible echo of any other booking, still
// blocks; a booking being created has no link yet.
// The live imports covering any night from `first` to `last` (UTC-midnight ms, inclusive).
const importsCovering = (first, last) => ({
  source: { $in: ["ical", "ical_parked"] },
  status: { $nin: ["cancelled", "rejected"] },
  checkIn: { $lt: new Date(last + DAY_MS) },
  checkOut: { $gte: new Date(first + DAY_MS) },
});

async function importedOverlap(propertyId, nights, bookingId) {
  if (!nights.length) return null;
  const pid = new mongoose.Types.ObjectId(String(propertyId));
  const first = nights[0].getTime();
  const last = nights[nights.length - 1].getTime();
  const rows = await Booking.find({
    propertyId: pid,
    _id: { $ne: bookingId },
    ...importsCovering(first, last),
  })
    .select("_id external.echo.suspect external.conflict.withBookingIds")
    .lean();
  const own = String(bookingId);
  const mirrorsThisBooking = (r) => {
    const ext = r.external || {};
    const linked = (ext.conflict && ext.conflict.withBookingIds) || [];
    return !!(ext.echo && ext.echo.suspect) && linked.some((id) => String(id) === own);
  };
  return rows.find((r) => !mirrorsThisBooking(r)) || null;
}

// Dated search's half of importedOverlap: which of `propertyIds` a live import
// blocks on any night in [nightFrom, nightTo). Checkout refuses those nights
// (reserveNights → importedOverlap) even when the import owns no ledger row:
// a night it shares with a host block, or an importer that stopped between
// saving the booking and claiming its nights. No booking is being created, so
// the echo exception does not apply. Uses the (propertyId, checkIn, checkOut) index.
async function listingsWithImports(propertyIds, nightFrom, nightTo, { maxTimeMS } = {}) {
  if (!propertyIds.length || !(nightTo > nightFrom)) return [];
  const q = Booking.distinct("propertyId", {
    propertyId: { $in: propertyIds.map((id) => new mongoose.Types.ObjectId(String(id))) },
    ...importsCovering(nightFrom.getTime(), nightTo.getTime() - DAY_MS),
  });
  return maxTimeMS ? q.maxTimeMS(maxTimeMS) : q;
}

// Rows for an iCal import may legitimately collide with local bookings (the
// external calendar mirrors them). Insert what is free, keep what exists.
async function ensureNightsBestEffort({ propertyId, nights, bookingId, kind }) {
  if (!nights.length) return;
  const pid = new mongoose.Types.ObjectId(propertyId);
  const docs = nights.map((date) => ({ propertyId: pid, date, bookingId, kind, expiresAt: null }));
  try {
    await BookingNight.insertMany(docs, { ordered: false });
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }
}

// Extends an unpaid hold if (and only if) we still own every night.
// Returns true when the hold is intact, false when any night was lost.
async function extendHold({ bookingId, nights, now = new Date() }) {
  if (!nights.length) return true;
  const owned = await BookingNight.countDocuments({ bookingId, date: { $in: nights } });
  if (owned !== nights.length) return false;
  await BookingNight.updateMany(
    { bookingId, expiresAt: { $ne: null } },
    { $set: { expiresAt: holdExpiry(now) } },
  );
  // a lapsed night another checkout reclaimed between the count and the
  // extension is gone: count again now that what is left can't be reclaimed
  return (await BookingNight.countDocuments({ bookingId, date: { $in: nights } })) === nights.length;
}

// Makes the nights permanent after payment. Returns the number of nights
// that were still ours; the caller treats < nights.length as a conflict.
async function finalizeNights({ bookingId, nights }) {
  if (!nights.length) return 0;
  await BookingNight.updateMany({ bookingId }, { $set: { expiresAt: null } });
  return BookingNight.countDocuments({ bookingId, date: { $in: nights } });
}

// Frees a booking's nights (all of them, or those not in `keep`). A night that
// a live imported booking still covers is HANDED to that import instead: the
// existing row changes owner in one atomic update, so the ledger (and the
// search that reads it) never shows that night free. Before this, the night
// stayed rowless until the next full calendar pass while /booking refused it
// (importedOverlap): search offered a night checkout would not sell (A9).
// Heirs are exactly the bookings importedOverlap treats as blocking.
//
// Every write is followed by a check, because a sync can change imports at any
// moment (the importer writes its booking first and its nights second):
//   handed over → the heir is re-read; nights it no longer covers are given back;
//   deleted     → imports are looked up again; one that arrived meanwhile (it
//                 could only share the night while our row existed) gets it.
const TERMINAL_STATUSES = ["cancelled", "rejected"];

function coversNight(b, t) {
  return !!b && !TERMINAL_STATUSES.includes(b.status) && utcDay(b.checkIn).getTime() <= t && t < utcDay(b.checkOut).getTime();
}

// Live imports on `propertyId` overlapping [first, last] nights, lowest _id first.
// While the releasing booking stays live (an admin date move, a clean-up), an import
// that merely mirrors it (importedOverlap's echo rule) is not an heir; once it is
// cancelled or deleted, its mirror blocks everyone else and does take over.
async function findHeirs(propertyId, releasingId, first, last, stillLive) {
  const found = await Booking.find({
    propertyId: new mongoose.Types.ObjectId(String(propertyId)),
    _id: { $ne: releasingId },
    source: { $in: ["ical", "ical_parked"] },
    status: { $nin: TERMINAL_STATUSES },
    checkIn: { $lt: new Date(last + DAY_MS) },
    checkOut: { $gte: new Date(first + DAY_MS) },
  })
    .select("_id status checkIn checkOut external.echo.suspect external.conflict.withBookingIds")
    .sort({ _id: 1 })
    .lean();
  if (!stillLive) return found;
  return found.filter((h) => {
    const ext = h.external || {};
    return !(ext.echo && ext.echo.suspect && ((ext.conflict && ext.conflict.withBookingIds) || []).some((id) => String(id) === String(releasingId)));
  });
}

// After night t was given to heirId: re-read the heir and give back what it no longer covers.
async function settleHeir(heirId, t) {
  const now = await Booking.findById(heirId).select("status checkIn checkOut").lean();
  if (coversNight(now, t)) return;
  const live = now && !TERMINAL_STATUSES.includes(now.status);
  await releaseNights(heirId, live ? { keep: nightsBetween(now.checkIn, now.checkOut) } : {});
}

// Returns the rows handed to imports ({ rowId, to }): a move that then fails takes them back (takeBack).
// propertyId: only that listing's nights (a booking moved to another listing on the same dates).
async function releaseNights(bookingId, { keep, propertyId } = {}) {
  const filter = { bookingId, ...(keep ? { date: { $nin: keep } } : {}), ...(propertyId ? { propertyId: new mongoose.Types.ObjectId(String(propertyId)) } : {}) };
  const rows = await BookingNight.find(filter).select("_id propertyId date").lean();
  const handed = [];
  if (!rows.length) return handed;
  const self = await Booking.findById(bookingId).select("status").lean();
  const stillLive = !!self && !TERMINAL_STATUSES.includes(self.status);
  const byProperty = new Map();
  for (const r of rows) {
    const k = String(r.propertyId);
    if (!byProperty.has(k)) byProperty.set(k, []);
    byProperty.get(k).push(r);
  }
  for (const [pid, list] of byProperty) {
    const times = list.map((r) => r.date.getTime());
    const heirs = await findHeirs(pid, bookingId, Math.min(...times), Math.max(...times), stillLive);
    for (const row of list) {
      const t = row.date.getTime();
      const heir = heirs.find((h) => coversNight(h, t));
      if (heir) {
        // Conditional on the row still being ours: a row that changed hands meanwhile is left alone.
        const res = await BookingNight.updateOne({ _id: row._id, bookingId }, { $set: { bookingId: heir._id, kind: "ical", expiresAt: null } });
        if (res.modifiedCount) {
          handed.push({ rowId: row._id, to: heir._id });
          await settleHeir(heir._id, t);
        }
        continue;
      }
      const del = await BookingNight.deleteOne({ _id: row._id, bookingId });
      if (!del.deletedCount) continue;
      const late = (await findHeirs(pid, bookingId, t, t, stillLive)).find((h) => coversNight(h, t));
      if (!late) continue;
      try {
        const doc = await BookingNight.create({ propertyId: row.propertyId, date: row.date, bookingId: late._id, kind: "ical", expiresAt: null });
        handed.push({ rowId: doc._id, to: late._id });
        await settleHeir(late._id, t);
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err; // someone took the night meanwhile: theirs
      }
    }
  }
  return handed;
}

// A change that did not happen (a failed admin move) takes back the nights its release handed
// to imports: only rows the import still holds, in place, permanent as they were.
async function takeBack(handed, bookingId, kind) {
  for (const h of handed || []) await BookingNight.updateOne({ _id: h.rowId, bookingId: h.to }, { $set: { bookingId, kind, expiresAt: null } });
}

// Re-arms the unpaid hold of a booking that is about to be paid: extends it
// when every night is still ours, otherwise (the hold expired and was
// reclaimed, or the booking predates the night index) takes the nights
// again if they are free. A pending booking is therefore payable for as
// long as its dates are free — exactly the pre-S behaviour — and refused
// only when someone else actually holds them.
async function secureHold({ propertyId, bookingId, nights, now = new Date() }) {
  if (await extendHold({ bookingId, nights, now })) {
    // SyncGuard: an OTA booking can share a night with a live hold (its
    // displacement lost a race with this very extension). Never let money
    // move for such a night: give the hold up and refuse.
    const pid = new mongoose.Types.ObjectId(String(propertyId));
    const imported = await importedOverlap(pid, nights, bookingId);
    if (imported) {
      await releaseNights(bookingId);
      return { ok: false, conflicts: [{ bookingId: imported._id, propertyId: pid, kind: "ical", date: null }] };
    }
    return { ok: true, extended: true };
  }
  // Take back only the nights it lost; the ones it still holds are extended.
  const mine = new Set((await BookingNight.find({ bookingId, date: { $in: nights } }).select("date").lean()).map((r) => r.date.getTime()));
  const missing = nights.filter((n) => !mine.has(n.getTime()));
  const reserved = await reserveNights({ propertyId, nights: missing, bookingId, kind: "booking", now });
  if (!reserved.ok) return reserved;
  // the nights it kept are checked against OTA bookings too (as when it held them all)
  const pid = new mongoose.Types.ObjectId(String(propertyId));
  const imported = await importedOverlap(pid, nights, bookingId);
  if (imported) {
    await releaseNights(bookingId);
    return { ok: false, conflicts: [{ bookingId: imported._id, propertyId: pid, kind: "ical", date: null }] };
  }
  await BookingNight.updateMany({ bookingId, date: { $in: nights }, expiresAt: { $ne: null } }, { $set: { expiresAt: holdExpiry(now) } });
  return { ok: true, extended: false };
}

// After a payment is confirmed: make our nights permanent, taking any we
// no longer hold if they are free. Returns { ok } or { ok: false, conflicts }.
// A live imported booking on any of the nights is a conflict even when the
// nights are ours (SyncGuard): the caller queues the booking for a human
// instead of confirming it silently.
async function securePermanent({ propertyId, bookingId, nights, now = new Date() }) {
  const kept = await finalizeNights({ bookingId, nights });
  if (kept === nights.length) {
    const pid = new mongoose.Types.ObjectId(String(propertyId));
    const imported = await importedOverlap(pid, nights, bookingId);
    if (imported) return { ok: false, conflicts: [{ bookingId: imported._id, propertyId: pid, kind: "ical", date: null }] };
    return { ok: true };
  }
  // Take only the nights it lost; the ones it still holds stay its own (a
  // paid booking queued for review must not give them up).
  const mine = new Set((await BookingNight.find({ bookingId, date: { $in: nights } }).select("date").lean()).map((r) => r.date.getTime()));
  const missing = nights.filter((n) => !mine.has(n.getTime()));
  const reserved = await reserveNights({ propertyId, nights: missing, bookingId, kind: "booking", now });
  if (!reserved.ok) return reserved;
  await finalizeNights({ bookingId, nights });
  return { ok: true, reclaimed: true };
}

// Hands every night a booking still holds to another booking, row by row in
// place (each row is conditional on still being the giver's), so the nights are
// never free in between. Returns how many rows moved.
async function transferNights(fromId, toId, kind) {
  const res = await BookingNight.updateMany({ bookingId: fromId }, { $set: { bookingId: toId, kind, expiresAt: null } });
  return res.modifiedCount || 0;
}

module.exports = {
  DAY_MS,
  transferNights,
  HOLD_MINUTES,
  utcDay,
  nightsBetween,
  holdExpiry,
  reserveNights,
  ensureNightsBestEffort,
  extendHold,
  finalizeNights,
  releaseNights,
  takeBack,
  secureHold,
  securePermanent,
  isDuplicateKeyError,
  importedOverlap,
  listingsWithImports,
};
