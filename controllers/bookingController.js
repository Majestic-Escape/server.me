const Booking = require("../models/Booking");
const { parseListQuery, listMeta, pageStages, searchRegex } = require("../utils/listQuery");
// Batch P: puppeteer-core / @sparticuz/chromium are loaded by the handlers
// that need them (see generatePdf / testPdf and utils/generateInvoicePDF).
const Payment = require("../models/Payment");
const moment = require("moment-timezone");
const jwt = require("jsonwebtoken");
const ListingProperty = require("../models/ListingProperty");
const { isPublicListing } = require("../utils/listingProjection");
const { resolveListingAccess } = require("../services/listingAccess");
const authMiddleware = require("../middleware/authMiddleware");
const Users = require("../models/User");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const Agenda = require("agenda");
const { sendEmail } = require("../utils/sendEmail");
const { quoteStay } = require("../services/pricing");
const notify = require("../services/bookingNotifications");
const User = require("../models/User");
const Razorpay = require("razorpay");
const getUnavailableDates = require("../services/getUnavailableDates");
const { blockedDates } = require("../services/blockedDates");
const { parseMDYToUTC, parseMDYToUTCBooking } = require("../utils/convertDate");
const HostPayout = require("../models/HostPayout");
const { changeToUpperCase } = require("../utils/convertToUpperCase");
const { paramsToObject } = require("../utils/paramsObject");
const agenda = require("../utils/agenda");
const generateInvoiceHTML = require("../utils/generateInvoiceHTML");
const generateInvoicePDF = (html) => require("../utils/generateInvoicePDF")(html); // lazy
const {
  generateBookingGuestListHTML,
} = require("../utils/generateBookingGuestList");
const { calTax } = require("../utils/tax");
const authz = require("../middleware/authz");
const { bookingForActor, bookingsForActor } = require("../utils/bookingView");
const { PUBLIC_USER_SELECT, SELF_USER_SELECT, toPublicUser } = require("../utils/sanitizeResponse");

// Populate for a list the caller reads as guest or host: the counterpart is
// fetched with the public projection, the caller's own record without
// secrets; an admin gets the documents unchanged (contact lock-down).
function populateFor(actor, role) {
  if (authz.isAdmin(actor)) return "userId propertyId hostId";
  return [
    { path: "userId", select: role === "guest" ? SELF_USER_SELECT : PUBLIC_USER_SELECT },
    { path: "hostId", select: role === "host" ? SELF_USER_SELECT : PUBLIC_USER_SELECT },
    { path: "propertyId" },
  ];
}
const inventory = require("../services/inventory");
const BookingNight = require("../models/BookingNight");

// Batch S: reads are scoped to the caller. Returns the id a non-admin may
// query for (their own), or the requested id for admins.
async function scopedId(req, requested) {
  const actor = await authz.resolveActor(req);
  if (!actor) return null;
  if (authz.isAdmin(actor)) return requested || null;
  return actor.id;
}
function isForbiddenScope(actorId, requested) {
  return !!requested && String(requested) !== String(actorId);
}
const TOKEN_EXPIRATION = "14d";
const mongoConnectionString = process.env.DB_URI;
const baseUrl = process.env.NEXTAUTH_URL;
const key = process.env.RAZORPAY_KEY_ID;
const secret = process.env.RAZORPAY_KEY_SECRET;
const adminEmail = process.env.ADMIN_EMAIL.split(",");
// Create a new booking
// exports.createBooking = async (req, res) => {
//   try {
//     const { propertyId, checkIn, checkOut } = req.body;

//     if (!propertyId || !checkIn || !checkOut) {
//       return res.status(400).json({
//         success: false,
//         message: "propertyId, checkIn and checkOut are required",
//       });
//     }

//     const newCheckIn = new Date(checkIn);
//     newCheckIn.setHours(0, 0, 0, 0);

//     const newCheckOut = new Date(checkOut);
//     newCheckOut.setHours(0, 0, 0, 0);

//     if (
//       Number.isNaN(newCheckIn.getTime()) ||
//       Number.isNaN(newCheckOut.getTime())
//     ) {
//       return res
//         .status(400)
//         .json({ success: false, message: "Invalid date format" });
//     }

//     if (newCheckIn >= newCheckOut) {
//       return res.status(400).json({
//         success: false,
//         message: "checkIn must be earlier than checkOut",
//       });
//     }

//     // Find overlapping bookings
//     const overlapping = await Booking.findOne({
//       propertyId,
//       status: { $nin: ["rejected", "cancelled"] },
//       checkIn: { $lt: newCheckOut },
//       checkOut: { $gt: newCheckIn }, // will catch overlap
//     }).lean();

//     if (overlapping) {
//       // ✅ Special allowance: if new checkIn == existing checkOut → allow
//       process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("S1");
// }
//       if (
//         newCheckIn.getTime() ===
//         new Date(overlapping.checkOut).setHours(0, 0, 0, 0)
//       ) {
//         // continue without blocking
//       } else {
//         return res.status(409).json({
//           success: false,
//           message: "Selected dates overlap with an existing booking",
//         });
//       }
//     }
//     process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("S3");
// }
//     // Save booking
//     const booking = new Booking({
//       ...req.body,
//       checkIn: newCheckIn,
//       checkOut: newCheckOut,
//     });

//     await booking.save();

//     res.status(200).json({ success: true, data: booking });
//   } catch (error) {
//     res.status(400).json({ success: false, error: error.message });
//   }
// };

// createBooking: moved to controllers/bookingLifecycleController.js (Batch S)

// Get all bookings (admin or host-specific)
exports.getAllBookings = async (req, res) => {
  try {
    const bookings = await Booking.find({
      source: "local",
      action: "user",
    }).populate("userId propertyId hostId");
    res.status(200).json({ success: true, data: bookings });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.getAnalyticsFilterBookings = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    const scope = authz.isAdmin(actor) ? {} : { hostId: actor.id };
    const bookings = await Booking.find({
      source: "local",
      action: "user",
      ...scope,
    }).populate(populateFor(actor, "host"));
    res.status(200).json({ success: true, data: bookingsForActor(bookings, actor) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};
// Get all filtered bookings (host-specific)
// exports.getBasicFilterBookings = async (req, res) => {
//   try {
//     const { search, status, from, to } = req.query;
//     process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("daysof", search, status, from, to);
// }
//     const bookings = await Booking.find({ source: "local" })
//       .populate("userId propertyId hostId")
//       .sort({ createdAt: -1 });

//     process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("what is", from, to);
// }
//     function filter(users) {
//       return users.filter((booking) => {
//         const matchesSearch =
//           booking.userId?.firstName
//             ?.toLowerCase()
//             .includes(search.toLowerCase()) ||
//           booking.userId?.lastName
//             ?.toLowerCase()
//             .includes(search.toLowerCase()) ||
//           (booking.userId?.firstName + " " + booking.userId?.lastName)
//             .toLowerCase()
//             .includes(search.toLowerCase()) ||
//           booking.propertyId?.title
//             ?.toLowerCase()
//             .includes(search.toLowerCase());

//         const matchesDate = from
//           ? new Date(booking.checkIn) >= new Date(from) &&
//             new Date(booking.checkIn) <= new Date()
//           : new Date(booking.checkIn) >= new Date(from);

//         const matchesStatus =
//           status.toLowerCase() === "all"
//             ? "true"
//             : booking.status?.toLowerCase() === status.toLowerCase();

//         return matchesSearch && matchesDate && matchesStatus;
//       });
//     }

//     const final = filter(bookings);
//     res.json({ success: true, data: final });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// };
// Sortable columns of the admin Bookings table → paths after the lookups.
const ADMIN_BOOKING_SORT = {
  checkIn: "checkIn",
  checkOut: "checkOut",
  createdAt: "createdAt",
  updatedAt: "updatedAt",
  price: "price",
  status: "status",
  paymentStatus: "paymentStatus",
  guest: "userId.firstName",
  title: "propertyId.title",
  hostEmail: "hostId.email",
};
const USER_SECRET_PROJECTION = { password: 0, otp: 0, otpRetries: 0, lockUntil: 0, tokenVersion: 0 };

// GET /booking/admin/analytics-filter — every filter, the search, the sort and
// the page are applied in one aggregation, so `total` is the filtered count
// (it used to be the count of every paid booking) and a search no longer loads
// the whole collection into memory.
exports.getAllFilterBookings = async (req, res) => {
  try {
    const { search, status, from, to, title, hostEmail } = req.query;
    const { page, limit, skip, sort, sortKey } = parseListQuery(req.query, {
      sortable: ADMIN_BOOKING_SORT,
      defaultSort: "checkIn:asc",
    });
    let date;
    if (to == from) {
      return res.json({ success: false, error: "toDate" });
    } else {
      date = parseMDYToUTC(from, to);
    }
    const filter = {
      source: "local",
      action: "user",
    };
    if (status && status.toLowerCase() !== "all") {
      filter.status = { $regex: new RegExp(status, "i") };
    }
    filter.checkIn = {};
    if (from) filter.checkIn.$gte = date.from;
    if (to) filter.checkIn.$lte = date.to;
    if (!from && !to) delete filter.checkIn;

    const afterLookup = [];
    const titleTerm = title && title.toLowerCase() !== "all" ? searchRegex(title) : null;
    if (titleTerm) afterLookup.push({ $match: { "propertyId.title": { $regex: titleTerm } } });
    const hostTerm = hostEmail && hostEmail.toLowerCase() !== "all" ? searchRegex(hostEmail) : null;
    if (hostTerm) afterLookup.push({ $match: { "hostId.email": { $regex: hostTerm } } });
    const term = searchRegex(search);
    if (term) {
      afterLookup.push({
        $match: {
          $or: [
            { "propertyId.title": { $regex: term } },
            { "userId.firstName": { $regex: term } },
            { "userId.lastName": { $regex: term } },
            {
              $expr: {
                $regexMatch: {
                  input: { $concat: [{ $ifNull: ["$userId.firstName", ""] }, " ", { $ifNull: ["$userId.lastName", ""] }] },
                  regex: term,
                },
              },
            },
          ],
        },
      });
    }

    const lookups = [
      { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "userId" } },
      { $unwind: { path: "$userId", preserveNullAndEmptyArrays: true } },
      { $lookup: { from: "users", localField: "hostId", foreignField: "_id", as: "hostId" } },
      { $unwind: { path: "$hostId", preserveNullAndEmptyArrays: true } },
      { $lookup: { from: "listingproperties", localField: "propertyId", foreignField: "_id", as: "propertyId" } },
      { $unwind: { path: "$propertyId", preserveNullAndEmptyArrays: true } },
    ];
    const secretProjection = {};
    for (const k of Object.keys(USER_SECRET_PROJECTION)) {
      secretProjection[`userId.${k}`] = 0;
      secretProjection[`hostId.${k}`] = 0;
    }
    for (const k of Object.keys(ListingProperty.EMBEDDING_PROJECTION)) secretProjection[`propertyId.${k}`] = 0;

    const [result] = await Booking.aggregate([
      { $match: filter },
      ...lookups,
      ...afterLookup,
      {
        $facet: {
          data: [{ $sort: sort }, ...pageStages({ skip, limit }), { $project: secretProjection }],
          count: [{ $count: "count" }],
        },
      },
    ]);
    const total = result.count[0]?.count || 0;
    res.json({ success: true, data: result.data, ...listMeta({ page, limit, total, sortKey }) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.getHostFilterBookingStats = async (req, res) => {
  try {
    const { search, status, from, to, title, hostEmail } = req.query;
    const hostId = await scopedId(req, req.query.hostId);

    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("All the data that we need", from, to);
    }

    const limit = req.query.limit || 10;
    const skip = req.query.skip || 0;
    const filter = {
      source: "local",
      action: "user",
    };
    let date;
    if (to == from) {
      return res.json({ success: false, error: "toDate" });
    } else {
      date = parseMDYToUTC(from, to);
    }

    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("rub testing", title, date.from, date.to, hostId);
    }
    if (status && status.toLowerCase() !== "all") {
      filter.status = { $regex: new RegExp(status, "i") };
    }
    if (hostId) {
      filter.hostId = hostId;
    }

    filter.checkIn = {};
    if (from) filter.checkIn.$gte = date.from;
    if (to) filter.checkIn.$lte = date.to;

    // Fetch bookings first
    let bookings = await Booking.find(filter)
      .populate(populateFor(await authz.resolveActor(req), "host"))
      .sort({ checkIn: 1 })
      .lean();

    // Apply property title & user search in JS
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("rub2", bookings);
    }

    if (title && title.toLowerCase() !== "all") {
      bookings = bookings.filter((item) =>
        item.propertyId?.title?.toLowerCase().includes(title.toLowerCase()),
      );
    }

    if (hostEmail && hostEmail.toLowerCase() !== "all") {
      bookings = bookings.filter((item) =>
        item.hostId?.email?.toLowerCase().includes(hostEmail.toLowerCase()),
      );
    }

    if (search) {
      const s = search.toLowerCase();
      bookings = bookings.filter(
        (b) =>
          b.propertyId?.title?.toLowerCase().includes(s) ||
          b.userId?.firstName.toLowerCase().includes(s) ||
          b.userId?.lastName.toLowerCase().includes(s) ||
          (b.userId?.firstName + " " + b.userId?.lastName)
            .toLowerCase()
            .includes(s),
      );
    }

    res.json({ success: true, data: bookingsForActor(bookings, await authz.resolveActor(req)) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.getHostFilterBookings = async (req, res) => {
  try {
    const { search, status, from, to, title, hostEmail } = req.query;
    const hostId = await scopedId(req, req.query.hostId);

    const limit = parseInt(req.query.limit) || 10;
    const skip = parseInt(req.query.skip) || 0;

    if (from && to && from === to) {
      return res.json({ success: false, error: "toDate" });
    }

    const date = from && to ? parseMDYToUTC(from, to) : null;

    /** ---------------- MATCH STAGE (BASE FILTER) ---------------- */
    const matchStage = {
      source: "local",
      action: "user",
      paymentStatus: "paid",
    };

    if (status && status.toLowerCase() !== "all") {
      matchStage.status = new RegExp(`^${status}$`, "i");
    }

    if (hostId) {
      matchStage.hostId = new mongoose.Types.ObjectId(hostId);
    }

    if (date) {
      matchStage.checkIn = {
        ...(from && { $gte: date.from }),
        ...(to && { $lte: date.to }),
      };
    }

    /** ---------------- AGGREGATION PIPELINE ---------------- */
    const pipeline = [
      { $match: matchStage },

      // user
      {
        $lookup: {
          from: "users",
          localField: "userId",
          foreignField: "_id",
          as: "userId",
        },
      },
      { $unwind: "$userId" },

      // property
      {
        $lookup: {
          from: "listingproperties",
          localField: "propertyId",
          foreignField: "_id",
          as: "propertyId",
        },
      },
      { $unwind: "$propertyId" },

      // host
      {
        $lookup: {
          from: "users",
          localField: "hostId",
          foreignField: "_id",
          as: "hostId",
        },
      },
      { $unwind: "$hostId" },
    ];
    // Contact lock-down: the guest is the counterpart of this list — only the
    // public user fields leave Mongo; the host's own record loses its secrets.
    const actor = await authz.resolveActor(req);
    if (!authz.isAdmin(actor)) {
      pipeline.push({
        $addFields: {
          userId: {
            _id: "$userId._id",
            firstName: "$userId.firstName",
            lastName: "$userId.lastName", // needed by the text filter below, removed from the response
            profilePicture: "$userId.profilePicture",
            about: "$userId.about",
            languages: "$userId.languages",
            averageRating: "$userId.averageRating",
            reviewCount: "$userId.reviewCount",
            avgPropertyRating: "$userId.avgPropertyRating",
            propertyReviewCount: "$userId.propertyReviewCount",
            createdAt: "$userId.createdAt",
          },
        },
      });
      pipeline.push({ $unset: ["hostId.otp", "hostId.otpRetries", "hostId.lockUntil", "hostId.tokenVersion", "hostId.password"] });
    }

    /** ---------------- TEXT FILTERS ---------------- */
    const textFilters = [];

    if (title && title.toLowerCase() !== "all") {
      textFilters.push({
        "propertyId.title": { $regex: title, $options: "i" },
      });
    }

    if (hostEmail && hostEmail.toLowerCase() !== "all") {
      textFilters.push({
        "hostId.email": { $regex: hostEmail, $options: "i" },
      });
    }

    if (search && search.trim()) {
      const s = search.trim();
      textFilters.push({
        $or: [
          { "propertyId.title": { $regex: s, $options: "i" } },
          { "userId.firstName": { $regex: s, $options: "i" } },
          { "userId.lastName": { $regex: s, $options: "i" } },
          {
            $expr: {
              $regexMatch: {
                input: {
                  $concat: ["$userId.firstName", " ", "$userId.lastName"],
                },
                regex: s,
                options: "i",
              },
            },
          },
        ],
      });
    }

    if (textFilters.length) {
      pipeline.push({ $match: { $and: textFilters } });
    }

    /** ---------------- SORT + PAGINATION ---------------- */
    pipeline.push(
      { $sort: { checkIn: 1 } },
      {
        $facet: {
          data: [{ $skip: skip }, { $limit: limit }],
          totalCount: [{ $count: "count" }],
        },
      },
    );

    /** ---------------- EXECUTE ---------------- */
    const result = await Booking.aggregate(pipeline);

    const bookings = result[0].data;
    const total = result[0].totalCount[0]?.count || 0;

    res.json({
      success: true,
      data: bookingsForActor(bookings, actor),
      total,
      limit,
      skip,
      hasMore: skip + limit < total,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

exports.getRevenueFilter = async (req, res) => {
  try {
    const { search, status, from, to, title, hostEmail } = req.query;
    const hostId = await scopedId(req, req.query.hostId);

    const filter = {};

    const date = parseMDYToUTC(from, to);

    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("rev", title, date.from, date.to, status);
    }
    if (status && status.toLowerCase() !== "all") {
      filter.status = { $regex: new RegExp(status, "i") };
    }

    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = date.from;
      if (to) filter.createdAt.$lte = date.to;
    }
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("rev1.5", title);
    }
    // Fetch bookings first
    let bookings = await HostPayout.find(filter)
      .populate([
        {
          path: "bookingId",
          model: "Booking",
          select: "userId checkIn checkOut",
          populate: {
            path: "userId",
            model: "User",
            select: "firstName", // the guest is shown by first name only (contact lock-down)
          },
        },
        {
          path: "propertyId",
          model: "ListingProperty",
          select: "title host",
        },
      ])
      .sort({ createdAt: -1 })
      .lean();

    // Apply property title & user search in JS
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("rev2", bookings);
    }
    if (hostId) {
      bookings = bookings.filter((item) => item.propertyId?.host == hostId);
    }
    if (title && title.toLowerCase() !== "all") {
      bookings = bookings.filter((item) =>
        item.propertyId?.title?.toLowerCase().includes(title.toLowerCase()),
      );
    }

    if (hostEmail && hostEmail.toLowerCase() !== "all") {
      bookings = bookings.filter((item) =>
        item.hostId?.email?.toLowerCase().includes(hostEmail.toLowerCase()),
      );
    }

    if (search) {
      const s = search.toLowerCase();
      // the host searches by title or the guest's first name (a lastName would crash the
      // optional chain on a deleted user and is never shown to the host anyway)
      bookings = bookings.filter(
        (b) =>
          b.propertyId?.title?.toLowerCase().includes(s) ||
          (b.bookingId?.userId?.firstName || "").toLowerCase().includes(s),
      );
    }

    const revenueActor = await authz.resolveActor(req);
    if (!authz.isAdmin(revenueActor)) {
      for (const b of bookings) {
        if (b.bookingId && b.bookingId.userId && typeof b.bookingId.userId === "object") b.bookingId.userId = toPublicUser(b.bookingId.userId, { fallbackName: "Guest" });
      }
    }
    res.json({ success: true, data: bookings });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// updateCloseModal: moved to controllers/bookingLifecycleController.js (Batch S)
exports.modifyBooking = async (req, res) => {
  try {
    const {
      bookingId,
      hostEmail,
      userEmail,
      adults,
      children,
      guest,
      property,
      from,
      to,
    } = req.query;

    if (!mongoose.isValidObjectId(String(bookingId))) {
      return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid bookingId" });
    }
    const date = parseMDYToUTCBooking(from, to);
    if (!date || !date.from || !date.to || !(date.from < date.to)) {
      return res.status(400).json({ success: false, code: "INVALID_DATES", message: "Invalid date range" });
    }
    const filter = {
      guests: Number(guest),
      adults: Number(adults),
      checkIn: date.from,
      checkOut: date.to,
    };
    if (![filter.guests, filter.adults].every((n) => Number.isInteger(n) && n >= 0)) {
      return res.status(400).json({ success: false, code: "VALIDATION", message: "guest and adults must be whole numbers" });
    }
    if (property && property.toLowerCase() != "all") {
      if (!mongoose.isValidObjectId(String(property))) {
        return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid property" });
      }
      filter.propertyId = property;
    }
    if (children) {
      filter.children = Number(children);
      if (!Number.isInteger(filter.children) || filter.children < 0) {
        return res.status(400).json({ success: false, code: "VALIDATION", message: "children must be a whole number" });
      }
    }
    const current = await Booking.findById(bookingId);
    if (!current) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }
    // SyncGuard: an imported OTA stay is the OTA's to change — moving it here
    // would block the wrong nights until the feed itself changes.
    if (["ical", "ical_parked"].includes(current.source)) {
      return res.status(409).json({ success: false, code: "EXTERNAL_BOOKING", message: "This stay comes from a connected booking site. Change it on that site — Majestic follows automatically." });
    }
    if (["rejected", "cancelled"].includes(current.status)) {
      return res.status(409).json({ success: false, code: "BOOKING_CLOSED", message: "This booking is closed, so its dates can't be changed." });
    }
    // An unpaid checkout hold holds its nights only until it expires: moving it
    // would leave them behind. Only a paid booking (or a host block) moves.
    if (current.action !== "host" && current.paymentStatus !== "paid") {
      return res.status(409).json({ success: false, code: "NOT_PAID", message: "Only paid bookings can be moved. This one is still waiting for payment." });
    }
    // Batch S: a date/property change moves inventory. Reserve the new nights
    // first (409 if any is taken), then release the old ones — never leave a
    // window where the booking blocks nothing or two ranges at once.
    const targetProperty = filter.propertyId || current.propertyId;
    const newNights = inventory.nightsBetween(filter.checkIn, filter.checkOut);
    const propertyChanged = String(targetProperty) !== String(current.propertyId);
    const target = await ListingProperty.findById(targetProperty).select("title basePrice guests host status ban").lean();
    if (!target) return res.status(404).json({ success: false, code: "LISTING_NOT_FOUND", message: "Listing not found" });
    if (propertyChanged && (!target.host || target.status !== "active" || target.ban === true)) {
      return res.status(409).json({ success: false, code: "LISTING_INACTIVE", message: "That listing isn't bookable right now." });
    }
    if (current.action !== "host") {
      const capacity = Number(target.guests);
      const children = filter.children ?? current.children ?? 0;
      if (Number.isFinite(capacity) && capacity > 0 && filter.adults + children > capacity) {
        return res.status(400).json({ success: false, code: "OVER_CAPACITY", message: `This stay allows up to ${capacity} guests` });
      }
      // What the guest paid must stay right: no partial charge or refund
      // happens here (owner rule 2026-11-30), so a change that alters the
      // total is refused with the reason. The same number of nights on the
      // same listing keeps the booked price by definition; otherwise the new
      // total is priced (same listing: the nightly price the guest booked at;
      // another listing: its price) and must equal what was paid.
      const oldNights = inventory.nightsBetween(current.checkIn, current.checkOut).length;
      const sameTerms = !propertyChanged && newNights.length === oldNights;
      const nightly = !propertyChanged && current.quote && Number.isFinite(current.quote.basePrice) ? current.quote.basePrice : target.basePrice;
      let newTotalPaise = null;
      if (!sameTerms) {
        try {
          newTotalPaise = quoteStay({ basePrice: nightly, nights: newNights.length }).totalPaise;
        } catch (err) {
          return res.status(409).json({ success: false, code: "PRICING_UNAVAILABLE", message: "This listing has no valid price, so the change can't be checked." });
        }
      }
      const paidPaise = current.quote && Number.isFinite(current.quote.totalPaise) ? current.quote.totalPaise : Math.round(Number(current.price) * 100);
      if (!sameTerms && newTotalPaise !== paidPaise) {
        const inr = (p) => `₹${(p / 100).toLocaleString("en-IN")}`;
        return res.status(409).json({
          success: false,
          code: "PRICE_WOULD_CHANGE",
          message: `This change would change the price from ${inr(paidPaise)} to ${inr(newTotalPaise)} (${oldNights} to ${newNights.length} night${newNights.length === 1 ? "" : "s"}${propertyChanged ? ", another listing" : ""}). Price changes can't be made here: keep the same number of nights and listing price, or cancel the booking (the guest is refunded in full) and ask the guest to book again.`,
          currentTotal: paidPaise / 100,
          newTotal: newTotalPaise / 100,
        });
      }
    }
    // the payout follows the listing
    if (propertyChanged) filter.hostId = target.host;
    const before = { checkIn: current.checkIn, checkOut: current.checkOut, title: null, hostId: current.hostId, adults: current.adults, children: current.children };
    if (propertyChanged) before.title = (await ListingProperty.findById(current.propertyId).select("title").lean())?.title || null;
    const blocksInventory = current.paymentStatus === "paid" && !["rejected", "cancelled"].includes(current.status);
    const moved = String(targetProperty) !== String(current.propertyId) || +new Date(current.checkIn) !== +filter.checkIn || +new Date(current.checkOut) !== +filter.checkOut;
    if (blocksInventory && moved && current.action !== "host") {
      // SyncGuard (docs/syncguard.md §7): moving a guest onto new nights is a
      // commitment like any booking — the target listing's OTA calendars
      // must be re-verified first.
      const verified = await require("../services/calendarSync").ensureVerified(targetProperty, { context: "admin_modify", checkOut: filter.checkOut });
      if (!verified.ok) {
        const message = verified.code === "BEYOND_SYNC_HORIZON" ? "These dates are beyond the two years the listing's booking sites are checked for." : "The listing's connected booking sites could not be re-checked just now. Try again in a few minutes.";
        return res.status(409).json({ success: false, code: verified.code, message, channels: verified.channels });
      }
    }
    // The stay's head count is its adults and children (as at booking time).
    filter.guests = filter.adults + (filter.children ?? current.children ?? 0);
    // 1. Take the new nights first (those it does not already hold): the old
    //    ones are given up only once the new ones are secured, so there is no
    //    moment in which an OTA import or another guest can take them.
    const samePlace = String(targetProperty) === String(current.propertyId);
    const added = [];
    if (blocksInventory && moved) {
      const held = new Set(samePlace ? inventory.nightsBetween(current.checkIn, current.checkOut).map((n) => n.getTime()) : []);
      added.push(...newNights.filter((n) => !held.has(n.getTime())));
      const reserved = await inventory.reserveNights({ propertyId: targetProperty, nights: added, bookingId: current._id, kind: current.action === "host" ? "block" : "booking", permanent: true });
      if (!reserved.ok) return res.status(409).json({ success: false, code: "DATES_UNAVAILABLE", message: "The new dates overlap with an existing booking" });
    }
    // 2. The booking itself, only as it was read (one cancelled or moved meanwhile is not touched).
    filter.nights = newNights.length;
    filter.updatedAt = new Date();
    if (moved) filter.datesChangedAt = filter.updatedAt;
    let data;
    try {
      data = await Booking.findOneAndUpdate(
        { _id: current._id, status: current.status, paymentStatus: current.paymentStatus, checkIn: current.checkIn, checkOut: current.checkOut, propertyId: current.propertyId },
        filter,
        { new: true },
      ).populate("userId hostId propertyId payment");
    } catch (err) {
      data = null;
      console.error("modifyBooking: booking update failed", String(current._id), err.message);
    }
    if (!data) {
      // the move did not happen: the nights just taken go back
      if (added.length) await BookingNight.deleteMany({ bookingId: current._id, propertyId: targetProperty, date: { $in: added } });
      return res.status(409).json({ success: false, code: "BOOKING_CHANGED", message: "This booking changed meanwhile (it was cancelled or moved), so nothing was changed. Refresh and try again." });
    }
    // 3. Give up the old nights it no longer needs (an OTA import still covering one takes it over).
    //    Also on a change that didn't move it: re-submitting a move whose release failed cleans up.
    //    A failed release never hides the change (it stands, and is told) — it is logged and retried once.
    if (blocksInventory && (moved || samePlace)) {
      const release = () => (samePlace ? inventory.releaseNights(current._id, { keep: newNights }) : inventory.releaseNights(current._id, { propertyId: current.propertyId }));
      try {
        await release().catch(release);
      } catch (err) {
        console.error("modifyBooking: old nights not released (re-submit the change to clean up)", String(current._id), err.message);
      }
    }
    // Recipients are the booking parties (were client-supplied addresses);
    // the guest and the host get the new dates, the admins template 40. A
    // mail failure is reported, never turned into a failed change.
    let notified = true;
    const guestsChanged = data.adults !== before.adults || (data.children ?? 0) !== (before.children ?? 0);
    if (moved || guestsChanged) {
      try {
        await notify.notifyDatesChanged(data, before);
      } catch (err) {
        notified = false;
        console.error("modifyBooking: notifications failed", String(data._id), err.message);
      }
    }
    res.status(200).json({ success: true, data: data, notified });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.updateFlag = async (req, res) => {
  try {
    const { id } = req.query;
    if (!mongoose.isValidObjectId(String(id))) {
      return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid booking id" });
    }
    const actor = await authz.resolveActor(req);
    const existing = await Booking.findById(id).select("hostId").lean();
    if (!existing) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }
    if (!(authz.isBookingHost(actor, existing) || authz.isAdmin(actor))) return authz.forbid(res);
    const data = await Booking.findByIdAndUpdate(id, { flag: true }, { new: true }).populate(
      "hostId propertyId userId payment",
    );
    if (!data) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }
    // Recipient is the booking's host (was a client-supplied address); the
    // names used to be undefined identifiers (ReferenceError → 500).
    const email = data.hostId?.email;
    // Contact lock-down: the host reads the guest's first name only.
    const userName = (data.userId?.firstName || "").trim() || "your guest";
    const lastName = `${data.hostId?.firstName || ""} ${data.hostId?.lastName || ""}`.trim();
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log(email);
    }
    const params = paramsToObject(userName, lastName, data);
    // const params = {
    //   userName: userName,
    //   hostName: hostName,
    //   hostEmail: data.hostId.email,
    //   hostContact: data.hostId.phoneNumber,
    //   guestEmail: data.userId.email,
    //   guestContact: data.userId.phoneNumber,
    //   bookingId: data._id,
    //   from: new Date(data.checkIn).toLocaleDateString(),
    //   to: new Date(data.checkOut).toLocaleDateString(),
    //   checkInTime: changeTime(data.propertyId.checkinTime),
    //   checkOutTime: changeTime(data.propertyId.checkoutTime),
    //   propertyTitle: data.propertyId.title,
    //   adults: data.adults,
    //   children: data.children,
    //   amount: data.price,
    //   paymentId: data.payment.paymentId,
    // };
    await sendEmail(email, 39, params);
    res.status(200).json({ success: true, data: bookingForActor(data, await authz.resolveActor(req)) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};
exports.getActiveBookings = async (req, res) => {
  try {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    // End of the day (11:59:59 PM)
    const endOfDay = new Date();
    endOfDay.setHours(23, 59, 59, 999);

    const now = new Date();
    const actor = await authz.resolveActor(req);
    const scope = authz.isAdmin(actor) ? {} : { hostId: actor.id };
    // Query: checkIn <= endOfDay AND checkOut >= startOfDay
    // action "user" = a guest's booking: a host's calendar block (and the block a host cancellation leaves) is not a booking
    const bookings = await Booking.find({
      checkIn: { $lte: endOfDay },
      checkOut: { $gte: startOfDay },
      action: "user",
      ...scope,
    }).populate(populateFor(actor, "host"));

    const bookingData = bookings.filter((item) => {
      if (!item.propertyId?.checkinTime || !item.propertyId?.checkoutTime) {
        return false; // skip if property has no time info
      }

      // Build full datetime objects for checkin & checkout
      const checkinDateTime = new Date(item.checkIn);
      checkinDateTime.setHours(item.propertyId.checkinTime, 0, 0, 0);

      const checkoutDateTime = new Date(item.checkOut);
      checkoutDateTime.setHours(item.propertyId.checkoutTime, 0, 0, 0);

      // Current time must fall between checkin and checkout datetimes
      return now >= checkinDateTime && now <= checkoutDateTime;
    });

    res.json({ success: true, data: bookingsForActor(bookingData, actor) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// The host picker of the admin pages: one { host, hostEmail } per host with
// an active listing (it used to return every active listing document).
exports.getAllHostEmails = async (req, res) => {
  const rows = await ListingProperty.find({ status: "active" }).select("host hostEmail").sort({ hostEmail: 1 }).lean();
  const seen = new Set();
  const data = [];
  for (const r of rows) {
    const key = String(r.host || r.hostEmail || "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    data.push({ _id: r._id, host: r.host, hostEmail: r.hostEmail });
  }
  res.status(200).json({ success: true, data });
};
exports.getAllUserBookings = async (req, res) => {
  try {
    const userId = await scopedId(req, req.query.userId);
    if (!userId) return res.status(403).json({ success: false, code: "FORBIDDEN" });
    const actor = await authz.resolveActor(req);
    const bookings = await Booking.find({
      userId: userId,
      source: "local",
      action: "user",
      // refunded = a paid booking that was later cancelled / declined with
      // its money returned: it must stay in the guest's history (Cancelled /
      // Rejected tabs). A payment linked to a booking that had already closed
      // (refund owed, services/refunds.js) keeps it visible too. Unpaid holds
      // are still left out.
      $or: [{ paymentStatus: { $in: ["paid", "refunded"] } }, { payment: { $ne: null } }],
    })
      .populate(populateFor(actor, "guest"))
      .populate({ path: "payment", select: "amount status paymentId paymentMethod refundId refundAmount refundedAt refundDue.status refundDue.amountPaise refundDue.processedAt refundDue.speed" })
      .sort({ createdAt: -1 })
      .lean();
    if (!bookings) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }
    res.status(200).json({ success: true, data: bookingsForActor(bookings, actor) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Get bookings for a specific user
exports.getBookingsByUser = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    if (!authz.isAdmin(actor) && isForbiddenScope(actor.id, req.params.userId)) return authz.forbid(res);
    const bookings = await Booking.find({
      userId: req.params.userId,
      source: "local",
      action: "user",
    }).populate(authz.isAdmin(actor) ? "propertyId hostId" : [{ path: "propertyId" }, { path: "hostId", select: PUBLIC_USER_SELECT }]);
    res.status(200).json({ success: true, data: bookingsForActor(bookings, actor) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Get bookings for a specific host
exports.getBookingsByHost = async (req, res) => {
  try {
    const actor = await authz.resolveActor(req);
    if (!authz.isAdmin(actor) && isForbiddenScope(actor.id, req.params.hostId)) return authz.forbid(res);
    const bookings = await Booking.find({
      hostId: req.params.hostId,
      source: "local",
      action: "user",
    }).populate(authz.isAdmin(actor) ? "userId propertyId" : [{ path: "propertyId" }, { path: "userId", select: PUBLIC_USER_SELECT }]);
    res.status(200).json({ success: true, data: bookingsForActor(bookings, actor) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.generatePdf = async (req, res) => {
  try {
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("🧪 Starting Puppeteer...");
    }

    const puppeteer = require("puppeteer-core");
    const browser = await puppeteer.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
      ],
    });

    const page = await browser.newPage();

    await page.setContent(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Invoice - Majestic Escape</title>
  <style>
    body {
      font-family: Arial, sans-serif;
      background-color: #f9fafb;
      display: flex;
      justify-content: center;
      padding: 40px 0;
      margin: 0;
    }

    .invoice-container {
      background-color: #fff;
      width: 100%;
      max-width: 700px;
      
      
      padding: 32px;
    }

    h1, h2, h3 {
      margin: 0;
      color: #1f2937;
    }

    p {
      margin: 4px 0;
    }

    .header {
      border-bottom: 1px solid #e5e7eb;
      padding-bottom: 16px;
      margin-bottom: 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .header img {
      width: 48px;
      height: 48px;
    }

    .section {
      margin-bottom: 24px;
    }

    .section h3 {
      font-size: 14px;
      font-weight: 600;
      margin-bottom: 6px;
    }

    .text-sm {
      font-size: 14px;
      color: #4b5563;
    }

    .text-gray {
      color: #6b7280;
    }

    .font-semibold {
      font-weight: 600;
    }

    .font-medium {
      font-weight: 500;
    }

    .border-t {
      border-top: 1px solid #e5e7eb;
    }

    .border-b {
      border-bottom: 1px solid #e5e7eb;
    }

    .py-4 {
      padding-top: 16px;
      padding-bottom: 16px;
    }

    .price-row {
      display: flex;
      justify-content: space-between;
      font-size: 14px;
      color: #374151;
    }

    .total-row {
      border-top: 1px solid #e5e7eb;
      margin-top: 8px;
      padding-top: 8px;
      font-weight: 600;
    }

    .underline a {
      text-decoration: underline;
      color: #2563eb;
      margin-right: 16px;
      font-size: 14px;
    }

    .footer {
      border-top: 1px solid #e5e7eb;
      padding-top: 16px;
      font-size: 12px;
      color: #6b7280;
    }

    .footer a {
      color: #2563eb;
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <div class="invoice-container">
    <!-- Header -->
    <div class="header">
      <div>
        <h1>Your receipt from Majestic Escape</h1>
        <p class="text-sm text-gray">
          Booking ID: <span class="font-medium text-gray">RC54F8Q3EA</span> · April 7, 2025
        </p>
      </div>
      <img src="logo.svg" alt="Logo" />
    </div>

    <!-- Property Info -->
    <div class="section">
      <h2 class="font-semibold">Parcem</h2>
      <p class="text-sm text-gray">1 night in Parcem</p>
      <p class="text-sm text-gray">Fri, Apr 25, 2025 – Sat, Apr 26, 2025</p>
      <p class="text-sm text-gray">Entire home/apt · 1 bed · 1 guest</p>
      <p class="text-sm text-gray">Hosted by <span class="font-medium">Olesia Shtanko</span></p>
      <div style="margin-top: 8px;">
        <p class="text-sm text-gray">
          Confirmation code: <span class="font-semibold">HM5ZA5R82N</span>
        </p>
        <div class="underline" style="margin-top: 8px;">
          <a href="#">Go to itinerary</a>
          <a href="#">Go to listing</a>
        </div>
      </div>
    </div>

    <!-- Traveler Info -->
    <div class="section border-t border-b py-4">
      <p class="text-sm">
        <span class="font-semibold">Traveler:</span> Deepam Lotlikar
      </p>
    </div>

    <!-- Cancellation Policy -->
    <div class="section">
      <h3>Cancellation policy</h3>
      <p class="text-sm text-gray">
        Free cancellation before 1:00 PM on Apr 20. After that, the reservation is non-refundable.
        Cutoff times are based on the listing’s local time.
      </p>
    </div>

    <!-- Price Breakdown -->
    <div class="section">
      <h3>Price breakdown</h3>
      <div class="text-sm">
        <div class="price-row"><span>₹2,500.00 × 1 night</span><span>₹2,500.00</span></div>
        <div class="price-row"><span>Majestic Escape service fee</span><span>₹352.94</span></div>
        <div class="price-row"><span>Taxes</span><span>₹300.00</span></div>
        <div class="price-row total-row"><span>Total (INR)</span><span>₹3,152.94</span></div>
      </div>
    </div>

    <!-- Payment Info -->
    <div class="section">
      <h3>Payment</h3>
      <div class="text-sm text-gray">
        <p>UPI</p>
        <p>April 7, 2025, 2:29:26 PM GMT+5:30</p>
        <p class="font-medium">₹3,152.94</p>
        <div class="price-row total-row">
          <span>Amount paid (INR)</span>
          <span>₹3,152.94</span>
        </div>
      </div>
    </div>

    <!-- Taxes Info -->
    <div class="section text-sm text-gray">
      <p>Occupancy taxes include CGST (In - Goa), SGST (In - Goa).</p>
      <p style="margin-top: 8px;">
        Majestic Escape Payments India Pvt. Ltd. is a limited payment collection agent of your Host.
        Upon payment of the total price to Majestic Escape Payments, your payment obligation to your host is satisfied.
      </p>
    </div>

    <!-- Footer -->
    <div class="footer">
      <p>
        Payment processed by Majestic Escape Payments India Pvt. Ltd.<br />
        c/o 4th floor, Statesman House, Barakhamba Road, Connaught Place, New Delhi - 110001
      </p>
      <p style="margin-top: 8px;">
        Level 9, Spaze i-Tech Park, A1 Tower, Sector 49, Sohna Road, Gurugram, India - 122018
      </p>
      <p style="margin-top: 8px;">
        <a href="https://www.majesticescape.in">www.majesticescape.in</a>
      </p>
    </div>
  </div>
</body>
</html>

    `);

    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
    });

    await browser.close();

    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("✅ PDF generated successfully, size:", pdfBuffer.length);
    }

    // 🧠 Critical headers
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": "inline; filename=test.pdf",
      "Content-Length": pdfBuffer.length,
    });

    // 🧱 Must use .end() to send binary data
    res.end(pdfBuffer);
  } catch (err) {
    console.error("❌ PDF generation failed:", err);
    res.status(500).send("Internal Server Error");
  }
};

// Test endpoint to check if PDF generation works
exports.testPdf = async (req, res) => {
  try {
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("🧪 Testing PDF generation...");
    }

    const puppeteer = require("puppeteer-core");
    const browser = await puppeteer.launch({
      headless: "new",
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();

    // Very simple HTML for testing
    await page.setContent(`
      <html>
        <body>
          <h1>Test PDF</h1>
          <p>This is a test PDF generated at ${new Date().toISOString()}</p>
          <p>If you can see this, PDF generation is working!</p>
        </body>
      </html>
    `);

    const pdfBuffer = await page.pdf({ format: "A4" });
    await browser.close();

    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("✅ Test PDF generated successfully");
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="test.pdf"');
    res.send(pdfBuffer);
  } catch (error) {
    console.error("❌ Test PDF failed:", error);
    res.status(500).json({
      success: false,
      error: "Test failed",
      message: error.message,
    });
  }
};
// Sortable columns of the admin Booking-history table (one row per guest).
const ADMIN_GUEST_HISTORY_SORT = {
  totalBookings: "totalBookings",
  totalAmountSpent: "totalAmountSpent",
  totalReviews: "totalReviews",
  lastCheckIn: "lastCheckIn",
  guest: "userId.firstName",
  email: "userId.email",
};

// GET /booking/users-by-host — confirmed bookings grouped by guest. Search,
// sort and paging happen in the pipeline; without ?page= / ?limit= the whole
// list is returned as before (the admin page paginates now).
exports.getBookingsByHostGroupByUsers = async (req, res) => {
  try {
    const { search, from, to, title, hostId } = req.query;
    const { page, limit, skip, sort, sortKey } = parseListQuery(req.query, {
      sortable: ADMIN_GUEST_HISTORY_SORT,
      defaultSort: "-totalBookings",
      defaultLimit: 0,
    });
    const filter = {
      source: "local",
      action: "user",
      status: "confirmed",
    };
    let date;
    if (to == from) {
      return res.json({ success: false, error: "toDate" });
    } else {
      date = parseMDYToUTC(from, to);
    }
    if (from || to) {
      filter.checkIn = {};
      if (from) filter.checkIn.$gte = date.from;
      if (to) filter.checkIn.$lte = date.to;
    }
    // ?hostId= is the HOST whose guests are listed (the admin picks a host
    // e-mail); it used to be applied to userId, so the picker never matched.
    if (hostId && hostId.toLowerCase() != "all") {
      if (!mongoose.Types.ObjectId.isValid(String(hostId))) return res.json({ success: true, data: [], ...listMeta({ page, limit, total: 0, sortKey }) });
      filter.hostId = new mongoose.Types.ObjectId(hostId);
    }
    const afterLookup = [];
    const titleTerm = title && title.toLowerCase() !== "all" ? searchRegex(title) : null;
    if (titleTerm) afterLookup.push({ $match: { "propertyId.title": { $regex: titleTerm } } });
    const term = searchRegex(search);
    if (term) {
      afterLookup.push({
        $match: {
          $or: [
            { "propertyId.title": { $regex: term } },
            { "userId.firstName": { $regex: term } },
            { "userId.lastName": { $regex: term } },
            { "userId.email": { $regex: term } },
            {
              $expr: {
                $regexMatch: {
                  input: { $concat: [{ $ifNull: ["$userId.firstName", ""] }, " ", { $ifNull: ["$userId.lastName", ""] }] },
                  regex: term,
                },
              },
            },
          ],
        },
      });
    }
    const [result] = await Booking.aggregate([
      { $match: filter },
      { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "userId" } },
      { $unwind: { path: "$userId", preserveNullAndEmptyArrays: true } },
      { $lookup: { from: "listingproperties", localField: "propertyId", foreignField: "_id", pipeline: [{ $project: { title: 1 } }], as: "propertyId" } },
      { $unwind: { path: "$propertyId", preserveNullAndEmptyArrays: true } },
      ...afterLookup,
      {
        $group: {
          _id: "$userId._id",
          totalBookings: { $sum: 1 },
          totalAmountSpent: { $sum: "$price" },
          totalReviews: { $sum: { $cond: [{ $eq: ["$reviewed", true] }, 1, 0] } },
          lastCheckIn: { $max: "$checkIn" },
          userId: { $first: { _id: "$userId._id", firstName: "$userId.firstName", lastName: "$userId.lastName", email: "$userId.email", averageRating: "$userId.averageRating", kyc: "$userId.kyc" } },
        },
      },
      {
        $facet: {
          data: [{ $sort: sort }, ...pageStages({ skip, limit })],
          count: [{ $count: "count" }],
        },
      },
    ]);
    const total = result.count[0]?.count || 0;
    res.json({ success: true, data: result.data, ...listMeta({ page, limit, total, sortKey }) });
  } catch (error) {
    console.error("Error fetching bookings:", error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Get a specific booking by ID
// getBookingById: moved to controllers/bookingLifecycleController.js (Batch S)

// Update a booking
// updateBooking: moved to controllers/bookingLifecycleController.js (Batch S)

// Reject a booking
// cancelBooking: moved to controllers/bookingLifecycleController.js (Batch S)

// cancelAdminBooking: moved to controllers/bookingLifecycleController.js (Batch S)

// Calendars of a listing that is not public (draft, in review, delisted,
// banned) answer only its host, an active admin or a confirmed, paid guest
// (docs/listing-visibility.md); everyone else is told it is not available.
// An unknown id keeps its old answer (an empty calendar). Runs before any
// calendar work — including the SyncGuard nudge — so a hidden listing costs
// one indexed read.
async function refuseHiddenCalendar(req, res, propertyId) {
  const listing = await ListingProperty.findById(propertyId).select("status ban host").lean();
  if (!listing || isPublicListing(listing)) return false;
  const { access } = await resolveListingAccess(listing, await authMiddleware.softActor(req));
  if (access !== "public") return false;
  res.status(404).json({ success: false, code: "LISTING_NOT_PUBLIC", message: "This stay isn't available", statusCode: 404 });
  return true;
}

exports.checkDates = async (req, res) => {
  try {
    const { propertyId } = req.params;
    if (await refuseHiddenCalendar(req, res, propertyId)) return;

    const today = new Date();
    today.setHours(0, 0, 0, 0); // normalize to midnight

    const bookings = await Booking.find({
      propertyId,
      paymentStatus: "paid",
      checkOut: { $gt: today }, // only future or today’s checkIn
      status: { $nin: ["rejected", "cancelled"] }, // exclude rejected & cancelled
    });

    const todayBooking = [];
    const datesArray = [];

    blockedDates(bookings, datesArray, todayBooking, today);

    // Batch S: nights under an unexpired checkout hold are unavailable too
    // (createBooking would refuse them), so the calendar never offers a date
    // the server will reject.
    // Except the caller's OWN unpaid hold: createBooking hands the same guest
    // the same pending booking back for those dates (idempotent re-submit),
    // so a guest who closed the payment window can pay again — before this,
    // their own hold was reported as booked and checkout said someone else
    // had taken the dates. Everyone else still sees the nights as held.
    const caller = await authMiddleware.softActor(req);
    const ownHolds =
      caller && caller.kind === "user"
        ? await Booking.find({ propertyId, userId: caller.id, status: "pending", paymentStatus: "unpaid" }).distinct("_id")
        : [];
    const held = await BookingNight.find({
      propertyId,
      expiresAt: { $gt: new Date() },
      date: { $gte: today },
      ...(ownHolds.length ? { bookingId: { $nin: ownHolds } } : {}),
    })
      .select("date")
      .lean();
    for (const row of held) {
      const key = new Date(row.date).toISOString().slice(0, 10);
      if (!datesArray.includes(key)) datesArray.push(key);
    }

    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("final output", datesArray);
    }
    // SyncGuard: a guest is looking at this stay's dates — refresh its OTA
    // calendars older than 5 min in the background (never blocks; bounded
    // per connection). The booking itself re-verifies at commitment.
    require("../services/calendarSync").nudgeProperty(propertyId, "calendar_view");
    res.json({ success: true, data: datesArray, today: todayBooking });
  } catch (err) {
    // a public endpoint: the detail goes to the log, never to the caller
    console.error("check-dates error", err.message);
    res.status(500).json({ success: false, message: "We couldn't load this calendar. Please try again." });
  }
};

exports.blockedDates = async (req, res) => {
  try {
    const { propertyId } = req.params;
    if (await refuseHiddenCalendar(req, res, propertyId)) return;

    const today = new Date();
    today.setHours(0, 0, 0, 0); // normalize to midnight

    const bookings = await Booking.find({
      propertyId,
      paymentStatus: "paid",
      checkOut: { $gt: today }, //checkin:gte:today
      status: { $nin: ["rejected", "cancelled"] }, // exclude rejected & cancelled
      action: "user",
    });
    const manualBlock = await Booking.find({
      propertyId,
      checkOut: { $gt: today }, // only future or today’s checkIn
      status: { $nin: ["rejected", "cancelled"] }, // exclude rejected & cancelled
      action: "host",
    });
    // console.log("bloc", bookings);
    const todayBooking = [];
    const datesArray = [];

    const todayHostBooking = [];
    const datesHostArray = [];
    blockedDates(bookings, datesArray, todayBooking, today);
    blockedDates(manualBlock, datesHostArray, todayHostBooking, today);

    res.json({
      success: true,
      data: datesArray,
      today: todayBooking,
      blocked: datesHostArray,
    });
  } catch (err) {
    // a public endpoint: the detail goes to the log, never to the caller
    console.error("blocked-dates error", err.message);
    res.status(500).json({ success: false, message: "We couldn't load this calendar. Please try again." });
  }
};

//host side unblocking dates that host blocked
// unblockDates: moved to controllers/bookingLifecycleController.js (Batch S)
// exports.checkDates = async (req, res) => {
//   try {
//     const { propertyId } = req.params;

//     const date = new Date();
//     date.setHours(0, 0, 0, 0); // normalize to midnight

//     const bookings = await Booking.find({
//       propertyId,
//       checkIn: { $gte: date }, // only future or today’s checkIn
//       status: { $nin: ["rejected", "cancelled"] }, // exclude rejected & cancelled
//     });

//     const todayBooking = [];
//     const datesArray = [];

//     const todayDate = new Date();
//     const today = new Date(todayDate.toLocaleDateString());

//     // const unavailableDates = await getUnavailableDates(propertyId);
//     for (const i of bookings) {
//       const checkIn = new Date(bookings[i].checkIn);
//       const checkOut = new Date(bookings[i].checkOut);
//       if (isNaN(checkIn.getTime()) || isNaN(checkOut.getTime())) {
//         return; // Skip invalid dates
//       }

//       const currentDate = new Date(checkIn);
//       process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("haya", currentDate, checkOut);
// }
//       while (currentDate <= checkOut && checkIn >= today) {
//         const formattedDate = currentDate.toISOString().split("T")[0]; // Alternative method
//         if (
//           currentDate.toISOString().split("T")[0] !==
//           checkOut.toISOString().split("T")[0]
//         ) {
//           datesArray.push(formattedDate);
//         }
//         currentDate.setDate(currentDate.getDate() + 1);
//       }

//       const newdate = new Date(checkIn.toLocaleDateString())
//         .toISOString()
//         .split("T")[0];

//       if (newdate == today.toISOString().split("T")[0]) {
//         const next = new Date(checkOut);
//         if (!todayBooking.includes(next)) {
//           todayBooking.push(next.setDate(next.getDate() + 1));
//         }
//       }
//     }

//     process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("final outpu", datesArray);
// }
//     res.json({ success: true, data: datesArray, today: todayBooking });
//   } catch (err) {
//     res.status(500).json({ success: false, message: err.message });
//   }
// };

//Cancel a booking (host)
// terminateBooking: moved to controllers/bookingLifecycleController.js (Batch S)

//Cancel a booking (user)
// exports.terminateUserBooking = async (req, res) => {
//   try {
//     const { bookingId, userEmail, hostEmail, userName, hostName } = req.body;

//     const booking = await Booking.findByIdAndUpdate(bookingId, {
//       status: "cancelled",
//     });
//     if (!booking) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Booking not found" });
//     }

//     const bookingData = await Booking.findById(bookingId);
//     if (!bookingData) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Check Out date not found" });
//     }
//     process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("get date", bookingData.checkOut);
// }
//     const futureDate = new Date(bookingData.checkOut);
//     const date1 = new Date();
//     const differenceInSeconds = (futureDate - date1) / 1000;

//     async function execute() {
//       process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("reached ex");
// }
//       const ObjectId = require("mongoose").Types.ObjectId;
//       const id = new ObjectId(`${bookingId}`);

//       const paymentStatus = await Payment.findOneAndUpdate(
//         { bookingId: id },
//         { status: "refund initiated" },
//         { new: true }
//       );
//       if (!paymentStatus) {
//         return res.status(404).json({
//           success: false,
//           message: "Payment refund initiation failed",
//         });
//       }

//       const instance = new Razorpay({ key_id: key, key_secret: secret });
//       const paymentData = await Payment.findOne({ bookingId: id });
//       const refund = await instance.payments.refund(paymentData.paymentId, {
//         amount: paymentData.amount,
//         speed: "normal",
//         notes: {
//           notes_key_1: "Full Refund",
//         },
//         receipt: `Refund No. ${bookingId}`,
//       });

//       return refund;
//     }
//     if (
//       bookingData.cancellationPolicy == "moderate" &&
//       differenceInSeconds >= moderate
//     ) {
//       const checkTransaction = await execute();
//       if (!checkTransaction) {
//         return;
//       }
//     }

//     if (
//       bookingData.cancellationPolicy == "flexible" &&
//       differenceInSeconds >= flexible
//     ) {
//       process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("now ex", differenceInSeconds);
// }
//       execute();
//     }

//     const ObjectId = require("mongoose").Types.ObjectId;
//     const id = new ObjectId(`${bookingId}`);
//     const updatePaymentData = await Payment.findOneAndUpdate(
//       { bookingId: id },
//       { status: "refunded" }
//     );
//     const updateBookingData = await Booking.findByIdAndUpdate(bookingId, {
//       status: "refunded",
//     });
//     const params = { userName: userName, hostName: hostName };

//     const adminEmail = "majesticescape.in@gmail.com";

//     await sendEmail(userEmail, 22, params);
//     await sendEmail(hostEmail, 20, params);
//     // await sendEmail(adminEmail, 21, params);

//     res.status(200).json({
//       success: true,
//       paymentData: updatePaymentData,
//       bookingData: updateBookingData,
//     });
//   } catch (error) {
//     res.status(400).json({ success: false, error: error.message });
//   }
// };
// terminateUserBooking: moved to controllers/bookingLifecycleController.js (Batch S)

// terminateNonUserBooking: moved to controllers/bookingLifecycleController.js (Batch S)

// Confirm a booking
// exports.confirmBooking = async (req, res) => {
//   try {
//     const { bookingId, userEmail, hostEmail, userName, hostName } = req.body;

//     // const generateToken = (payload) => {
//     //   return jwt.sign({ bookingId: payload }, process.env.JWT_SECRET, {
//     //     expiresIn: TOKEN_EXPIRATION,
//     //   }); // expires in 14 days
//     // };
//     // const token = generateToken(bookingId);
//     // if (!token) {
//     //   throw new error("Unsucessful token");
//     // }

//     // const confirmationUrl = `${baseUrl}/rating?token=${token}&booking=${bookingId}`;
//     // // const params = { userFirstName: "abc", url: confirmationUrl };
//     // const agenda = new Agenda({ db: { address: mongoConnectionString } });
//     // agenda.define("sendReviewEmail", async (job, done) => {
//     //   await sendEmail(userEmail, 12, params);
//     //   done();
//     // });
//     // function findSecondsDifference(date1, date2) {
//     //   const oneSecond_ms = 1000;
//     //   const date1_ms = date1.getTime();
//     //   const date2_ms = date2.getTime();
//     //   const delay = 5 * 60 * 60 * 1000;
//     //   const difference_ms = date2_ms - date1_ms + delay;
//     //   return Math.round(difference_ms / oneSecond_ms);
//     // }

//     // const checkOutBooking = await Booking.findById(bookingId);

//     // const futureDate = new Date(checkOutBooking.checkOut);

//     // await booking.save();
//     // await sendOTPEmail(recipient, firstName, otp);

//     // var secsFromNow = findSecondsDifference(new Date(), futureDate);

//     const booking = await Booking.findByIdAndUpdate(bookingId, {
//       status: "confirmed",
//     }).populate("propertyId payment hostId userId");

//     if (!booking) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Booking not found" });
//     }
//     const params = paramsToObject(userName, hostName, booking);

//     const adminEmail = "admin@majesticescape.in";

//     await sendEmail(userEmail, 10, params);
//     await sendEmail(hostEmail, 19, params);
//     await sendEmail(adminEmail, 18, params);
//     // (async function () {
//     //   try {
//     //     await agenda.start();
//     //     await agenda.schedule("in 2 minutes", "sendReviewEmail");
//     //     // agenda.schedule(secsFromNow + " seconds", "sendReviewEmail");
//     //   } catch (err) {
//     //     console.error("Agenda start failed:", err.message);
//     //   }
//     // })();
//     res.status(200).json({ success: true });
//     //  res.status(200).json({ success: true, data: booking });
//   } catch (error) {
//     res.status(400).json({ success: false, error: error.message });
//   }
// };

// confirmBooking: moved to controllers/bookingLifecycleController.js (Batch S)
// exports.confirmInstantBooking = async (req, res) => {
//   try {
//     const { bookingId, userId, propertyTitle } = req.body;
//     const booking = await Booking.findByIdAndUpdate(bookingId, {
//       status: "confirmed",
//     }).populate("hostId userId");

//     if (!booking) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Booking not found" });
//     }
//     const bookingStatus = booking.status;
//     const hostEmail = booking.hostId.email;
//     const userEmail = booking.userId.email;
//     const adminEmail = "admin@majesticescape.in";

//     const generateToken = (payload) => {
//       return jwt.sign({ bookingId: payload }, process.env.JWT_SECRET, {
//         expiresIn: TOKEN_EXPIRATION,
//       }); // expires in 14 days
//     };
//     const token = generateToken(bookingId);
//     if (!token) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Unsucessful token" });
//     }

//     const userConfirmationUrl = `${baseUrl}/rating?token=${token}&booking=${bookingId}`;
//     const hostConfirmationUrl = `${baseUrl}/rating?token=${token}&booking=${bookingId}`;
//     const params = {
//       userName: booking.userId.firstName + " " + booking.userId.lastName,
//       hostName: booking.hostId.firstName + " " + booking.hostId.lastName,
//       propertyTitle: propertyTitle,
//       userUrl: userConfirmationUrl,
//       hostUrl: hostConfirmationUrl,
//     };
//     const agenda = new Agenda({ db: { address: mongoConnectionString } });
//     agenda.define("sendReviewEmail", async (job, done) => {
//       process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("Agenda Function");
// }
//       const { userEmail, hostEmail, params, bookingStatus } = job.attrs.data;
//       if (bookingStatus == "confirmed") {
//         process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("Agenda Function Inside");
// }
//         await sendEmail(userEmail, 12, params);
//         await sendEmail(hostEmail, 43, params);
//         process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("Agenda Function complete");
// }
//         done();
//       }
//     });
//     function findSecondsDifference(date1, date2) {
//       const oneSecond_ms = 1000;
//       const date1_ms = date1.getTime();
//       const date2_ms = date2.getTime();
//       const delay = 5 * 60 * 60 * 1000;
//       const difference_ms = date2_ms - date1_ms + delay;
//       return Math.round(difference_ms / oneSecond_ms);
//     }

//     // const checkOutBooking = await Booking.findById(bookingId);

//     const futureDate = new Date(booking.checkOut);

//     // await booking.save();
//     // await sendOTPEmail(recipient, firstName, otp);

//     // var secsFromNow = findSecondsDifference(new Date(), futureDate);
//     // const params = { userFirstName: "Test" };

//     // await sendEmail(userEmail, 35, params);
//     // await sendEmail(hostEmail, 34, params);
//     // await sendEmail(adminEmail, 36, params);

//     (async function () {
//       try {
//         process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("Agenda Started");
// }
//         await agenda.start();
//         await agenda.schedule("in 2 minutes", "sendReviewEmail", {
//           userEmail,
//           hostEmail,
//           params,
//           bookingStatus,
//         });
//         // agenda.schedule(secsFromNow + " seconds", "sendReviewEmail");
//       } catch (err) {
//         console.error("Agenda start failed:", err.message);
//       }
//     })();
//     res.status(200).json({ success: true });
//     //  res.status(200).json({ success: true, data: booking });
//   } catch (error) {
//     res.status(400).json({ success: false, error: error.message });
//   }
// };
// Mark booking as paid

// confirmInstantBooking: moved to controllers/bookingLifecycleController.js (Batch S)

// markBookingAsPaid: moved to controllers/bookingLifecycleController.js (Batch S)

// Delete a booking
// deleteBooking: moved to controllers/bookingLifecycleController.js (Batch S)

// Refund rules: services/cancellationPolicy.js (the published policy)
