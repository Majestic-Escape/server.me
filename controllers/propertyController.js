const Property = require("../models/Property");
const ListingProperty = require("../models/ListingProperty");
const { parseListQuery, listMeta, pageStages, searchRegex } = require("../utils/listQuery");
const Booking = require("../models/Booking");
const { sendEmail } = require("../utils/sendEmail");
const {
  dummyHostData,
  dummyReviewsData,
  dummyPropertyData,
} = require("../utils/data");
const User = require("../models/User");
const { default: mongoose } = require("mongoose");
const { changeToUpperCase } = require("../utils/convertToUpperCase");
const BankDetail = require("../models/BankDetail");
const agenda = require("../utils/agenda");
const adminEmail = process.env.ADMIN_EMAIL.split(",");
const kycHostForm = require("../models/KycHostForm");
const {
  sanitizeProperty,
  sanitizeProperties,
  SAFE_HOST_SELECT,
} = require("../utils/sanitizeResponse");
const { resolveListingAccess, nonPublicView, ownedListingsFilter, hostIdForEmail } = require("../services/listingAccess");
const authMiddleware = require("../middleware/authMiddleware");
const listingPublish = require("../services/listingPublish");
const relatedStays = require("../services/relatedStays");
// Batch P — public catalogue: card projection, edge-cache policy, change
// notifications and the authoritative night ledger for date searches.
const BookingNight = require("../models/BookingNight");
const inventory = require("../services/inventory");
const prebook = require("../services/calendarSync/prebook");
// A dated search's availability reads stop here and answer AVAILABILITY_UNVERIFIED.
const AVAILABILITY_MAX_MS = Number(process.env.SEARCH_AVAILABILITY_MAX_MS) || 2000;
const { catalogueCache } = require("../utils/httpCache");
const { CARD_PROJECTION, CARD_MASK_CONTEXT, publicListingFilter, isPublicListing, pageParams } = require("../utils/listingProjection");
const { checkListingWrite, refusePublicText, LISTING_TEXT_SELECT, checkListingImages, refuseImages } = require("../utils/publicTextPolicy");
const { notifyListingChanged } = require("../services/listingChanged");
const authz = require("../middleware/authz");
// Place-aware search (docs/place-search.md).
const placeSearch = require("../services/placeSearch");
const { parseSearchQuery, refuseSearchParam, SearchParamError, MAX_LOCATION_LENGTH } = require("../utils/searchParams");

// Host listing writes were `$set: req.body`: a host could activate their own
// listing (no admin review), mark it KYC-complete / bank-verified, unban it,
// forge its rating or hand it to another host. These fields belong to the
// server, the admin or the host's KYC — never to the wizard's PUT body.
const HOST_IMMUTABLE_LISTING_FIELDS = [
  "_id",
  "id",
  "host",
  "hostEmail",
  "kycStatus",
  "bankDetails",
  "validRegistrationNo",
  "ban",
  "badge",
  "averageRating",
  "reviewCount",
  "embedding",
  "embeddingUpdatedAt",
  "embeddingVersion",
  "createdAt",
  "updatedAt",
  "__v",
];
// A host may leave the status alone, park a draft ("incomplete") or submit
// it for review ("processing"). Activation is the admin's decision and
// delisting / relisting have their own routes.
const HOST_SETTABLE_STATUSES = ["incomplete", "processing"];

function stripHostImmutableFields(body) {
  const patch = { ...(body || {}) };
  for (const field of HOST_IMMUTABLE_LISTING_FIELDS) delete patch[field];
  return patch;
}
// Host fields the approve / delist / update handlers read for their emails
// and responses — never the whole user document.
const HOST_CONTACT_SELECT = "firstName lastName phoneNumber kyc bank";

exports.getCustomSearch = async (req, res) => {
  let params;
  try {
    params = parseSearchQuery(req.query);
  } catch (error) {
    if (error instanceof SearchParamError) return refuseSearchParam(res, error);
    throw error;
  }
  try {
    // Cacheable at the edge unless dates are involved: availability moves
    // with bookings, which the listing tags do not cover.
    if (!catalogueCache(req, res, { cacheable: !(params.from && params.to) })) return;

    // Authoritative availability, the rules checkout applies: a listing is
    // unavailable when any of the requested nights is held in the night
    // ledger (a paid or still-valid unpaid booking, a host block, an iCal
    // import), or is covered by a live iCal import that owns no row there
    // (inventory.listingsWithImports). Expired holds and cancelled bookings
    // hold no nights. Read in parallel with the listings below; settled
    // either way so a failure is reported, never left unhandled.
    const dated = !!(params.nightFrom && params.nightTo && params.nightTo > params.nightFrom);
    const ledger = dated
      ? BookingNight.distinct("propertyId", {
          date: { $gte: params.nightFrom, $lt: params.nightTo },
          $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
        })
          .maxTimeMS(AVAILABILITY_MAX_MS)
          .then((ids) => ({ ids }), (err) => ({ err }))
      : null;

    // One aggregate: every active listing's location (to place it, to know
    // whether a place has stays at all and to find the nearest ones) and the
    // ids that pass the non-date filters. Strict, nearby, near-me and text
    // modes all run on this single result, so a search is at most 3 ops.
    const [facets] = await ListingProperty.aggregate([
      { $match: publicListingFilter() },
      {
        $facet: {
          inv: [{ $project: placeSearch.LOCATION_PROJECTION }],
          open: [{ $match: params.filter }, { $project: { _id: 1 } }],
        },
      },
    ]);
    const inv = placeSearch.classifyAll(facets ? facets.inv : []);
    const openIds = new Set((facets ? facets.open : []).map((d) => String(d._id)));
    let booked = new Set();
    // Stays whose checkout could not verify the dates now (prebook.unverifiedListings): not offered, and named.
    let unverified = new Set();
    if (dated) {
      try {
        const held = await ledger;
        if (held.err) throw held.err;
        booked = new Set(held.ids.map(String));
        const unclaimed = [...openIds].filter((id) => !booked.has(id));
        const [imported, unchecked] = await Promise.all([
          inventory.listingsWithImports(unclaimed, params.nightFrom, params.nightTo, { maxTimeMS: AVAILABILITY_MAX_MS }),
          prebook.unverifiedListings(unclaimed, { checkOut: params.nightTo, maxTimeMS: AVAILABILITY_MAX_MS }),
        ]);
        for (const id of imported) booked.add(String(id));
        unverified = new Set([...unchecked].filter((id) => !booked.has(id)));
      } catch (err) {
        // Never a list that looks checked: the caller learns availability is unknown.
        console.error("Search availability check failed:", err && err.message);
        return res.status(503).json({ success: false, code: "AVAILABILITY_UNVERIFIED", message: "We couldn't check availability for these dates right now. Please try again in a moment." });
      }
    }
    const live = placeSearch.livePlaces(inv);
    let counts = null;
    const stays = (id) => (counts || (counts = placeSearch.countPlaces(inv, live))).get(id) || 0;
    const scope = placeSearch.resolveScope({ placeId: params.placeId, point: params.point, location: params.location, explicitType: !!params.filter.propertyType }, { live, stays, inv });
    const { rows, search } = placeSearch.plan(scope, { inv, openIds, booked: unverified.size ? new Set([...booked, ...unverified]) : booked });
    // A dated search names the stays it would have shown but could not check, so a client can say "couldn't check
    // availability" rather than "booked" (and never offers them: checkout would refuse AVAILABILITY_UNVERIFIED).
    if (dated) search.unverified = unverified.size ? placeSearch.plan(scope, { inv, openIds, booked }).rows.map((r) => r.id).filter((id) => unverified.has(id)) : [];
    search.query = params.location || null;

    const paging = pageParams(req.query, 16);
    const pageRows = rows.slice(paging.skip, paging.skip + paging.limit);
    let data = [];
    if (pageRows.length) {
      const docs = await ListingProperty.find(publicListingFilter({ _id: { $in: pageRows.map((r) => r.id) } }))
        .select(CARD_PROJECTION)
        .select(CARD_MASK_CONTEXT)
        .lean();
      const byId = new Map(docs.map((d) => [String(d._id), d]));
      data = pageRows
        .map((r) => {
          const doc = byId.get(r.id);
          if (!doc) return null; // deactivated between the two reads
          const card = sanitizeProperty(doc);
          if (typeof r.distanceKm === "number") card.distanceKm = r.distanceKm;
          return card;
        })
        .filter(Boolean);
    }

    res.json({
      data,
      pagination: {
        totalCount: rows.length,
        totalPages: Math.ceil(rows.length / paging.limit),
      },
      search,
    });
  } catch (error) {
    console.error("Search error:", error);
    res.status(400).json({
      success: false,
      error: error.message,
    });
  }
};

// exports.getAdminFilter = async (req, res) => {
//   try {
//     const { search, hostId } = req.query;

//     const filter = { status: "active" };
//     const limit = req.query.limit || 10;
//     const skip = req.query.skip || 0;
//     if (hostId && hostId.toLowerCase() != "all") {
//       filter.host = new mongoose.Types.ObjectId(hostId);
//     }
//     let user = await User.findById(hostId).limit(limit).skip(skip);
//     if (!user) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Could not find the user" });
//     }
//     if (search) {
//       const s = search.toLowerCase();
//       user = user.filter(
//         (b) =>
//           b.phoneNumber?.toLowerCase().includes(s) ||
//           `${b.firstName} ${b.lastName}`.toLowerCase().includes(s)
//       );
//     }

//     res.json({ success: true, data: user });
//   } catch (error) {
//     console.error("Search error:", error);
//     res.status(400).json({
//       success: false,
//       error: error.message,
//     });
//   }
// };
exports.getPropertyCount = async (req, res) => {
  try {
    const { city } = req.query;
    const cities = typeof city === "string" ? city.split(",").map((c) => c.trim()).filter(Boolean).slice(0, 50) : [];
    if (cities.length === 0) {
      return res.status(400).json({
        success: false,
        message: "cities must be a non-empty array",
      });
    }
    if (!catalogueCache(req, res)) return;
    // A home card's number is the number of stays its page lists: each name
    // goes through the search's own scope + plan with no filters and no
    // dates, exactly as /location/<name> asks for it — the stays in the
    // place ("Panjim" counts listings saved as "Panaji"), or, when it has
    // none, the nearest ones the page falls back to (≤ 250 km). Counting
    // only the stays inside made a card say 0 while its page listed 13.
    // One read for every name.
    const docs = await ListingProperty.find(publicListingFilter()).select(placeSearch.LOCATION_PROJECTION).lean();
    const inv = placeSearch.classifyAll(docs);
    const live = placeSearch.livePlaces(inv);
    const openIds = new Set(inv.map((c) => c.id));
    const booked = new Set();
    let counts = null;
    const stays = (id) => (counts || (counts = placeSearch.countPlaces(inv, live))).get(id) || 0;
    const result = cities.map((name) => {
      const lower = name.toLowerCase();
      // the search refuses a longer location (utils/searchParams.js)
      if (name.length > MAX_LOCATION_LENGTH) return { city: lower, count: 0 };
      const scope = placeSearch.resolveScope({ location: name }, { live, stays, inv });
      return { city: lower, count: placeSearch.plan(scope, { inv, openIds, booked }).rows.length };
    });

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};
// Sortable columns of the admin Hosts (host-history) table → Mongo paths.
const ADMIN_HOST_SORT = {
  firstName: "firstName",
  lastName: "lastName",
  email: "email",
  createdAt: "createdAt",
  allPropertyCount: "allPropertyCount",
  activePropertyCount: "activePropertyCount",
  inactivePropertyCount: "inactivePropertyCount",
  kycDocCount: "kycDocCount",
};

exports.getAdminFilter = async (req, res) => {
  try {
    const { search } = req.query;

    const { page, limit, skip, sort, sortKey } = parseListQuery(req.query, {
      sortable: ADMIN_HOST_SORT,
      defaultSort: "-createdAt",
    });
    const term = searchRegex(search);
    // the same search narrows both the page and the count, so totalPages is right
    const searchStages = term
      ? [
          {
            $match: {
              $or: [
                { email: { $regex: term } },
                { firstName: { $regex: term } },
                { lastName: { $regex: term } },
                {
                  $expr: {
                    $regexMatch: {
                      input: { $concat: [{ $ifNull: ["$firstName", ""] }, " ", { $ifNull: ["$lastName", ""] }] },
                      regex: term,
                    },
                  },
                },
              ],
            },
          },
        ]
      : [];
    const pipeline = [
      // 1️⃣ Lookup ACTIVE properties
      {
        $lookup: {
          from: "listingproperties",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [{ $eq: ["$host", "$$userId"] }],
                },
              },
            },
            { $project: { _id: 1 } }, // counted, never read
          ],
          as: "allProperties",
        },
      },
      {
        $lookup: {
          from: "listingproperties",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$host", "$$userId"] },
                    { $eq: ["$status", "active"] },
                  ],
                },
              },
            },
            { $project: { _id: 1 } },
          ],
          as: "activeProperties",
        },
      },
      {
        $lookup: {
          from: "listingproperties",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$host", "$$userId"] },
                    { $eq: ["$status", "inactive"] },
                  ],
                },
              },
            },
            { $project: { _id: 1 } },
          ],
          as: "inactiveProperties",
        },
      },

      // 2️⃣ Lookup KYC documents
      {
        $lookup: {
          from: "kychostdatas",
          localField: "_id",
          foreignField: "hostId",
          as: "kycDocs",
        },
      },
      {
        $lookup: {
          from: "kychostdatas",
          localField: "_id",
          foreignField: "hostId",
          as: "kycDetails",
        },
      },

      // 3️⃣ Count both
      {
        $addFields: {
          allPropertyCount: { $size: "$allProperties" },
          activePropertyCount: { $size: "$activeProperties" },
          inactivePropertyCount: { $size: "$inactiveProperties" },
          kycDocCount: { $size: "$kycDocs" },
        },
      },

      // 4️⃣ OR CONDITION (IMPORTANT PART)
      {
        $match: {
          $or: [
            { allPropertyCount: { $gte: 1 } },
            { kycDocCount: { $gte: 1 } },
          ],
        },
      },

      // 5️⃣ Split results
      {
        $facet: {
          // 🔹 A) Filtered + paginated users
          data: [
            ...searchStages,
            { $sort: sort },
            ...pageStages({ skip, limit }),
            {
              $project: {
                password: 0,
                otp: 0,
                otpRetries: 0,
                lockUntil: 0,
                tokenVersion: 0,
                allProperties: 0,
                activeProperties: 0,
                inactiveProperties: 0,
                kycDocs: 0,
              },
            },
          ],

          // 🔹 B) GLOBAL email list (constant)
          allEligibleHostEmails: [
            {
              $project: {
                _id: 0,
                email: 1,
              },
            },
          ],

          // 🔹 C) Total count AFTER OR condition + search
          filteredCount: [...searchStages, { $count: "count" }],
          // propertyStats: [
          //   {
          //     $group: {
          //       _id: null,
          //       totalProperties: { $sum: "$totalPropertyCount" },
          //       totalActiveProperties: { $sum: "$activePropertyCount" },
          //     },
          //   },
          // ],
        },
      },
    ];

    const result = await User.aggregate(pipeline);

    const totalHost = result[0].filteredCount[0]?.count || 0;

    const meta = listMeta({ page, limit, total: totalHost, sortKey });
    res.json({
      success: true,
      data: result[0].data,
      resultsPerPage: limit,
      allEligibleHostEmails: result[0].allEligibleHostEmails.map(
        (u) => u.email,
      ),
      ...meta,
    });
  } catch (error) {
    console.error("Search error:", error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

exports.timing = async (req, res) => {
  try {
    const { checkinTime, checkoutTime, propertyId } = req.body;

    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("db", propertyId, checkinTime, checkoutTime);
    }
    const property = await ListingProperty.findByIdAndUpdate(propertyId, {
      checkinTime: checkinTime,
      checkoutTime: checkoutTime,
    });
    if (!property) {
      return res
        .status(404)
        .json({ success: false, message: "Property not found" });
    }
    if (property.status === "active") await notifyListingChanged([propertyId], "timing"); // shown on the stay page
    res.status(200).json({ success: true, data: property });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

exports.getTiming = async (req, res) => {
  try {
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("enetered the gettim");
    }
    const { propertyId } = req.params;

    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("propertyId:", propertyId);
    }
    if (!propertyId || propertyId === "undefined") {
      return res
        .status(400)
        .json({ success: false, message: "propertyId missing" });
    }
    if (!mongoose.Types.ObjectId.isValid(propertyId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid propertyId" });
    }
    // Host or admin only (route guard); the check-in / check-out hours and
    // nothing else — this used to return the whole raw listing to any
    // signed-in user (exact street, precise point, unpublished text).
    const property = await ListingProperty.findById(propertyId).select("checkinTime checkoutTime").lean();
    if (!property) {
      return res
        .status(404)
        .json({ success: false, message: "Property not found" });
    }
    res.status(200).json({ success: true, data: { _id: property._id, checkinTime: property.checkinTime, checkoutTime: property.checkoutTime } });
  } catch (error) {
    res.status(500).json({
      message: "Failed to fetch properties time",
      error: error.message,
    });
  }
};
// Home page grid (and its legacy twin /properties/dynamic): newest active
// listings as cards. Edge-cached under the `listings` tag; a listing write
// purges it (services/listingChanged.js).
async function listActiveCards(req, res) {
  try {
    if (!catalogueCache(req, res)) return;
    const { page, limit, skip } = pageParams(req.query, 16);
    const { type } = req.query;
    const query = { status: { $in: ["active", "completed"] }, ban: { $ne: true } };
    if (type) query.propertyType = type;

    const [properties, totalProperties] = await Promise.all([
      ListingProperty.find(query)
        .select(CARD_PROJECTION)
        .select(CARD_MASK_CONTEXT)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ListingProperty.countDocuments(query),
    ]);

    const totalPages = Math.ceil(totalProperties / limit);
    const hasMore = page * limit < totalProperties;
    res.status(200).json({
      properties: sanitizeProperties(properties),
      currentPage: page,
      totalPages,
      totalProperties,
      hasMore,
      resultsPerPage: limit,
    });
  } catch (error) {
    console.error("Error fetching properties:", error);
    res.status(500).json({
      message: "Failed to fetch properties",
      error: error.message,
    });
  }
}
exports.getFrontPageAllStays = listActiveCards;
exports.getAllStays = listActiveCards;
// GET /properties/id-and-name/:hostId — admin only (it used to hand anyone a
// host's whole listing documents; no client calls it). Cards, newest first,
// at most 50.
exports.getIdandName = async (req, res) => {
  try {
    const hostId = req.params.id;
    const data = await ListingProperty.find(publicListingFilter({ host: hostId }))
      .select(CARD_PROJECTION)
      .select(CARD_MASK_CONTEXT)
      .sort({ createdAt: -1, _id: -1 })
      .limit(50)
      .lean();

    // Sanitize properties to remove hostEmail and other sensitive data
    const sanitizedData = sanitizeProperties(data);

    res.status(200).json({
      data: sanitizedData,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      message: "Failed to fetch properties",
      error: error.message,
    });
  }
};
exports.getAllStaticProperties = async (req, res) => {
  try {
    // Get pagination parameters from query
    const page = parseInt(req.query.page) || 1;
    // public and was unbounded; no client sends a limit (the site's only caller uses the default)
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 30, 1), 100);
    const skip = (page - 1) * limit;

    // Get filter parameters
    const { type } = req.query;

    // Build query object
    let query = {};
    if (type) {
      query.type = type;
    }

    // Execute queries in parallel for better performance
    const [properties, totalProperties] = await Promise.all([
      Property.find(query)
        .sort({ createdAt: -1 }) // Sort by newest first
        .skip(skip)
        .limit(limit)
        .lean(), // Use lean() for better performance
      Property.countDocuments(query),
    ]);

    // Calculate pagination metadata
    const totalPages = Math.ceil(totalProperties / limit);
    const hasMore = page * limit < totalProperties;

    // Sanitize properties to remove host contact info
    const sanitizedProperties = sanitizeProperties(properties);

    // Send response
    res.status(200).json({
      properties: sanitizedProperties,
      currentPage: page,
      totalPages,
      totalProperties,
      hasMore,
      resultsPerPage: limit,
    });
  } catch (error) {
    console.error("Error fetching properties:", error);
    res.status(500).json({
      message: "Failed to fetch properties",
      error: error.message,
    });
  }
};

// controllers/propertyController.js
// Public, anonymous list. Used to return every listing regardless of status
// (drafts, pending, delisted — with host ids and rules) and filtered on a
// field the schema does not have. Batch P: active listings only, as cards,
// same envelope; `type` means propertyType like the other public lists.
exports.getAllProperties = async (req, res) => {
  try {
    if (!catalogueCache(req, res)) return;
    const { page, limit, skip } = pageParams(req.query, 30);
    const { type } = req.query;
    const query = publicListingFilter();
    if (type) query.propertyType = type;

    const [properties, totalProperties] = await Promise.all([
      ListingProperty.find(query)
        .select(CARD_PROJECTION)
        .select(CARD_MASK_CONTEXT)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ListingProperty.countDocuments(query),
    ]);

    // Calculate pagination metadata
    const totalPages = Math.ceil(totalProperties / limit);
    const hasMore = page * limit < totalProperties;

    // Sanitize properties to remove hostEmail and other sensitive data
    const sanitizedProperties = sanitizeProperties(properties);

    // Send response
    res.status(200).json({
      properties: sanitizedProperties,
      currentPage: page,
      totalPages,
      totalProperties,
      hasMore,
      resultsPerPage: limit,
    });
  } catch (error) {
    console.error("Error fetching properties:", error);
    res.status(500).json({
      message: "Failed to fetch properties",
      error: error.message,
    });
  }
};

exports.getProcessingListingsForAdmin = async (req, res) => {
  try {
    // ---- STATS ----
    const totalListings = await ListingProperty.countDocuments({});
    const totalActiveListings = await ListingProperty.countDocuments({
      status: "active",
    });
    const totalPendingListings = await ListingProperty.countDocuments({
      status: "processing",
    });

    // Count how many listings were created "today"
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0); // midnight of current day
    const listingsToday = await ListingProperty.countDocuments({
      createdAt: { $gte: startOfToday },
    });

    // ---- PAGINATION FOR PROCESSING LISTINGS ----
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 30;
    const skip = (page - 1) * limit;

    // We want only "processing" listings
    const query = { status: "processing" };

    // Fetch the listing data in parallel
    const [properties, totalProperties] = await Promise.all([
      ListingProperty.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ListingProperty.countDocuments(query),
    ]);

    const totalPages = Math.ceil(totalProperties / limit);
    const hasMore = page * limit < totalProperties;

    return res.status(200).json({
      // Stats
      totalListings,
      totalActiveListings,
      totalPendingListings,
      listingsToday,
      // Listings
      properties,
      currentPage: page,
      totalPages,
      totalProperties,
      hasMore,
      resultsPerPage: limit,
    });
  } catch (error) {
    console.error("Error fetching admin listings:", error);
    res.status(500).json({
      message: "Failed to fetch admin listings",
      error: error.message,
    });
  }
};

// exports.getFilteredListingsForAdmin = async (req, res) => {
//   try {
//     // ---- STATS ----
//     const totalListings = await ListingProperty.countDocuments({});
//     const totalActiveListings = await ListingProperty.countDocuments({
//       status: "active",
//     });
//     const totalPendingListings = await ListingProperty.countDocuments({
//       status: "processing",
//     });

//     // Count how many listings were created "today"
//     const startOfToday = new Date();
//     startOfToday.setHours(0, 0, 0, 0); // midnight of current day
//     const listingsToday = await ListingProperty.countDocuments({
//       createdAt: { $gte: startOfToday },
//     });

//     // ---- PAGINATION FOR FILTERED LISTINGS ----
//     const page = parseInt(req.query.page, 10) || 1;
//     const limit = parseInt(req.query.limit, 10) || 30;
//     const skip = (page - 1) * limit;

//     // Get the status filter from the query
//     const statusFilter = req.query.status || "all"; // Default to 'all' if no status is provided
//     if (process.env.NEXT_PUBLIC_ENV === "dev") {
//       console.log("Status", statusFilter);
//     }

//     // Prepare the query based on the status filter
//     let query = {};
//     if (statusFilter !== "all") {
//       query.status = statusFilter; // Only filter by status if it's not 'all'
//     }

//     // Fetch the listing data in parallel
//     const [properties, totalProperties] = await Promise.all([
//       ListingProperty.find(query)
//         .populate("host")
//         .sort({ updatedAt: -1 })
//         .skip(skip)
//         .limit(limit)
//         .lean(),
//       ListingProperty.countDocuments(query),
//     ]);

//     const totalPages = Math.ceil(totalProperties / limit);
//     const hasMore = page * limit < totalProperties;
//     if (process.env.NEXT_PUBLIC_ENV === "dev") {
//       console.log(properties);
//     }
//     return res.status(200).json({
//       // Stats
//       totalListings,
//       totalActiveListings,
//       totalPendingListings,
//       listingsToday,
//       // Listings
//       properties,
//       currentPage: page,
//       totalPages,
//       totalProperties,
//       hasMore,
//       resultsPerPage: limit,
//     });
//   } catch (error) {
//     console.error("Error fetching filtered listings for admin:", error);
//     res.status(500).json({
//       message: "Failed to fetch filtered listings for admin",
//       error: error.message,
//     });
//   }
// };

// Sortable columns of the admin Properties table → Mongo paths.
const ADMIN_LISTING_SORT = {
  title: "title",
  propertyType: "propertyType",
  placeType: "placeType",
  guests: "guests",
  bedrooms: "bedrooms",
  beds: "beds",
  bathrooms: "bathrooms",
  basePrice: "basePrice",
  status: "status",
  kycStatus: "kycStatus",
  hostEmail: "host.email",
  hostName: "host.firstName",
  hostKyc: "host.kyc",
  hostBank: "host.bank",
  createdAt: "createdAt",
  updatedAt: "updatedAt",
};

exports.getFilteredListingsForAdmin = async (req, res) => {
  try {
    const { search } = req.query;
    // ?status[$in][]=… parses to an object: only a plain string may reach $match.
    const status = typeof req.query.status === "string" ? req.query.status : undefined;

    const { page, limit, skip, sort, sortKey } = parseListQuery(req.query, {
      sortable: ADMIN_LISTING_SORT,
      defaultSort: "-updatedAt",
      defaultLimit: 30,
    });

    const matchStage = {};

    if (status) {
      if (status !== "all") {
        matchStage.status = status;
      } else {
        matchStage.status = { $nin: ["incomplete"] };
      }
    }

    const term = searchRegex(search);
    if (term) {
      // Title, the host's account e-mail, the listing's own e-mail copy (what
      // the table's Email column shows) and the host's name, "First Last".
      matchStage.$or = [
        { title: { $regex: term } },
        { hostEmail: { $regex: term } },
        {
          $expr: {
            $regexMatch: {
              input: { $ifNull: ["$host.email", ""] },
              regex: term,
            },
          },
        },
        {
          $expr: {
            $regexMatch: {
              input: { $concat: [{ $ifNull: ["$host.firstName", ""] }, " ", { $ifNull: ["$host.lastName", ""] }] },
              regex: term,
            },
          },
        },
      ];
    }

    const pipeline = [
      {
        $lookup: {
          from: "users",
          localField: "host",
          foreignField: "_id",
          as: "host",
        },
      },
      { $unwind: { path: "$host", preserveNullAndEmptyArrays: true } },
      {
        $facet: {
          /* ---------- FILTERED DATA ---------- */
          data: [
            { $match: matchStage },
            { $sort: sort },
            ...pageStages({ skip, limit }),
            // Aggregations bypass the model's embedding exclusion, and the
            // joined user document must not carry credentials to the admin UI.
            {
              $project: {
                ...ListingProperty.EMBEDDING_PROJECTION,
                "host.password": 0,
                "host.otp": 0,
                "host.otpRetries": 0,
                "host.lockUntil": 0,
                "host.tokenVersion": 0,
              },
            },
          ],

          /* ---------- PAGINATION COUNT (FILTERED) ---------- */
          totalFilteredCount: [{ $match: matchStage }, { $count: "count" }],

          /* ---------- GLOBAL STATS (UNFILTERED) ---------- */
          stats: [
            {
              $group: {
                _id: null,
                totalList: {
                  $sum: {
                    $cond: [{ $ne: ["$status", "incomplete"] }, 1, 0],
                  },
                },
                totalActive: {
                  $sum: {
                    $cond: [{ $eq: ["$status", "active"] }, 1, 0],
                  },
                },
                totalProcessing: {
                  $sum: {
                    $cond: [{ $eq: ["$status", "processing"] }, 1, 0],
                  },
                },
              },
            },
          ],
        },
      },
    ];

    const [result] = await ListingProperty.aggregate(pipeline);

    const properties = result.data;

    const totalProperties = result.totalFilteredCount[0]?.count || 0;

    const totalPages = Math.ceil(totalProperties / limit);
    const hasMore = page < totalPages;
    const stats = result.stats[0] || {
      totalActive: 0,
      totalProcessing: 0,
      totalList: 0,
    };
    return res.status(200).json({
      properties,
      currentPage: page,
      totalPages,
      totalProperties,
      hasMore,
      resultsPerPage: limit,
      totalActiveListings: stats.totalActive,
      totalProcessingListings: stats.totalProcessing,
      totalList: stats.totalList,
      ...listMeta({ page, limit, total: totalProperties, sortKey }),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      message: "Failed to fetch filtered listings for admin",
      error: error.message,
    });
  }
};

// --- Publication and delisting (docs/listing-visibility.md) ----------------
// Going live is decided by services/listingPublish.js (one transaction that
// fences the host account: a banned / deactivated / missing host never gets a
// live listing, whatever runs concurrently). Cache notifications and e-mails
// run only after the commit, each on its own: an e-mail failure never undoes
// or hides a committed change, and never blocks the cache purge.

const publishRefusal = (res, err) => listingPublish.sendPublishError(res, err);

// The host's CURRENT account e-mail (never the listing's hostEmail copy, which
// can be stale after an account e-mail change). null when the listing has no
// host account — the host e-mail is then skipped, not sent to a stale address.
function hostRecipient(listing) {
  const host = listing && listing.host;
  return listingPublish.hostEmailOf(host && host._id ? host._id : host);
}

async function afterCommit(label, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`${label} side effect failed:`, err && err.message);
  }
}

// PATCH /properties/admin/approve/:id — an admin publishes a listing that was
// submitted for review (processing) or delisted (inactive). Approving a live
// listing again is a no-op (no write, no e-mail).
exports.approveListing = async (req, res) => {
  try {
    const { id } = req.params; // listing ID
    let result;
    try {
      result = await listingPublish.publishListing({ listingId: id, mode: "approve" });
    } catch (err) {
      if (err instanceof listingPublish.PublishError) return publishRefusal(res, err);
      throw err;
    }
    const updatedListing = await ListingProperty.findById(id).populate({ path: "host", select: HOST_CONTACT_SELECT });
    if (!updatedListing) {
      return res.status(404).json({ message: "Listing not found" });
    }
    if (!result.already) {
      await afterCommit("approve notify", () => notifyListingChanged([id], "approve")); // PUBLIC_CHANGE: processing → active
      await afterCommit("approve e-mail", async () => {
        const host = updatedListing.host || {};
        const params = {
          hostName: host.firstName + " " + host.lastName,
          propertyId: id,
          hostEmail: await hostRecipient(updatedListing),
          propertyTitle: updatedListing.title,
          createdAt: new Date().toLocaleDateString(),
          updatedAt: new Date().toLocaleDateString(),
          state: updatedListing.address && updatedListing.address.state,
          city: updatedListing.address && updatedListing.address.city,
        };
        // re-approval after an admin delist has its own templates
        if (result.before.delist == "admin") {
          await Promise.all(adminEmail.map((email) => sendEmail(email.trim(), 48, params)));
          if (params.hostEmail) await sendEmail(params.hostEmail, 49, params);
        } else {
          if (params.hostEmail) await sendEmail(params.hostEmail, 25, params);
          await Promise.all(adminEmail.map((email) => sendEmail(email.trim(), 26, params)));
        }
      });
    }
    return res.status(200).json({
      message: "Listing approved successfully",
      data: updatedListing,
    });
  } catch (error) {
    console.error("Error approving listing:", error);
    return res.status(500).json({
      message: "Failed to approve listing",
      error: error.message,
    });
  }
};

// PATCH /properties/host/reactivate/:id — the host relists a listing THEY
// delisted (inactive + delist:"host"). A draft, a listing in review, an
// admin-delisted or banned one, or an old delisted row without that
// provenance goes live only through an admin approval.
exports.reactivate = async (req, res) => {
  try {
    const { id } = req.params; // listing ID
    const actor = req.actor || null;
    try {
      await listingPublish.publishListing({
        listingId: id,
        mode: "reactivate",
        hostId: authz.isAdmin(actor) ? null : actor && actor.id,
      });
    } catch (err) {
      if (!(err instanceof listingPublish.PublishError)) throw err;
      // the clients key on this exact answer for an admin-delisted listing
      if (err.code === "LISTING_ADMIN_DELISTED") {
        return res.status(200).json({ message: "Listing reactivation failed", listing: "adminDelist" });
      }
      return publishRefusal(res, err);
    }
    const updatedListing = await ListingProperty.findById(id).populate({ path: "host", select: HOST_CONTACT_SELECT });
    if (!updatedListing) {
      return res.status(404).json({ message: "Listing not found" });
    }
    await afterCommit("reactivate notify", () => notifyListingChanged([id], "reactivate")); // PUBLIC_CHANGE: inactive → active
    return res.status(200).json({
      message: "Listing reactivated successfully",
      listing: updatedListing,
    });
  } catch (error) {
    console.error("Error approving listing:", error);
    return res.status(500).json({
      message: "Failed to approve listing",
      error: error.message,
    });
  }
};

async function delistParams(listing) {
  const host = listing.host || {};
  return {
    hostName: host.firstName + " " + host.lastName,
    propertyId: listing._id,
    city: listing.address && listing.address.city,
    state: listing.state,
    delistDate: new Date().toLocaleDateString(),
    hostEmail: await hostRecipient(listing),
    hostContact: host.phoneNumber,
  };
}

// PATCH /properties/host/delist/:id — the host takes THEIR live listing off
// the site (records delist:"host", which is what makes it relistable without
// review). Only a live listing can be delisted this way; ownership is part of
// the write (an admin acting here may delist any live listing).
exports.hostDeListing = async (req, res) => {
  try {
    const { id } = req.params;
    const actor = req.actor || null;
    const filter = { _id: id, status: "active", ban: { $ne: true } };
    if (!authz.isAdmin(actor)) filter.host = actor && actor.id;
    const updatedListing = await ListingProperty.findOneAndUpdate(
      filter,
      { $set: { status: "inactive", delist: "host" } },
      { new: true },
    ).populate({ path: "host", select: HOST_CONTACT_SELECT });
    if (!updatedListing) {
      const exists = await ListingProperty.exists({ _id: id });
      if (!exists) return res.status(404).json({ message: "Listing not found" });
      return res.status(409).json({ success: false, code: "LISTING_NOT_LIVE", message: "Only a live listing can be delisted", statusCode: 409 });
    }
    await afterCommit("delist notify", () => notifyListingChanged([id], "delist")); // PUBLIC_CHANGE: active → inactive
    await afterCommit("delist e-mail", async () => {
      const params = await delistParams(updatedListing);
      if (params.hostEmail) await sendEmail(params.hostEmail, 29, params);
      await Promise.all(adminEmail.map((email) => sendEmail(email.trim(), 49, params)));
    });
    return res.status(200).json({
      sucess: true,
      message: "Listing delisted successfully",
      listing: updatedListing,
    });
  } catch (error) {
    console.error("Error approving delisting:", error);
    return res.status(500).json({
      message: "Failed to approve delisting",
      error: error.message,
    });
  }
};

// PATCH /properties/admin/delist/:id — an admin takes a listing down
// (delist:"admin": the host cannot relist it; only an admin approval can).
exports.adminDeListing = async (req, res) => {
  try {
    const { id } = req.params;
    // A draft that was never submitted is not delisted (delist → approve
    // would publish it without a review). The admin decision replaces a ban
    // marker: an unban no longer brings this listing back.
    const updatedListing = await ListingProperty.findOneAndUpdate(
      { _id: id, status: { $ne: "incomplete" } },
      { $set: { status: "inactive", delist: "admin", ban: false } },
      { new: true },
    ).populate({ path: "host", select: HOST_CONTACT_SELECT });
    if (!updatedListing) {
      if (await ListingProperty.exists({ _id: id })) {
        return res.status(409).json({ success: false, code: "LISTING_NOT_SUBMITTED", message: "A draft that was never submitted cannot be delisted", statusCode: 409 });
      }
      return res.status(404).json({ message: "Listing not found" });
    }
    await afterCommit("admin-delist notify", () => notifyListingChanged([id], "admin-delist")); // PUBLIC_CHANGE: active → inactive
    await afterCommit("admin-delist e-mail", async () => {
      const params = await delistParams(updatedListing);
      if (params.hostEmail) await sendEmail(params.hostEmail, 27, params);
      await sendEmail(adminEmail, 28, params);
    });
    return res.status(200).json({
      sucess: true,
      message: "Listing delisted successfully",
      data: updatedListing,
    });
  } catch (error) {
    console.error("Error approving delisting:", error);
    return res.status(500).json({
      message: "Failed to approve delisting",
      error: error.message,
    });
  }
};


// GET /properties/:id/related — "More stays hosted by …" and "Similar stays
// nearby" for a public stay (docs/related-stays.md). Public data only, the
// same for every caller (no auth). Only ?fresh=1 (the site server's
// secret-gated cache bypass) is accepted; anything else is refused before any
// database work. Edge-cache headers are installed only once the final body
// is ready and only for a public source — an unknown / non-public source or
// a read that changed under us stays no-store.
exports.getRelatedStays = async (req, res) => {
  // one canonical spelling per listing (ids are lower-case hex): case variants
  // would each be a separate edge entry and a fresh scan
  if (/[A-F]/.test(req.params.id)) {
    return res.status(400).json({ success: false, code: "INVALID_PARAM", message: "Use the lower-case listing id", statusCode: 400 });
  }
  const keys = Object.keys(req.query || {});
  if (keys.some((k) => k !== "fresh") || (req.query.fresh !== undefined && req.query.fresh !== "1")) {
    return res.status(400).json({ success: false, code: "INVALID_PARAM", message: "Only ?fresh=1 is accepted here", statusCode: 400 });
  }
  try {
    // One cache decision per request: a `fresh` bypass (secret checked here,
    // before any DB work) is answered no-store; otherwise the public / CDN
    // headers go on only for a cacheable answer, once it is known.
    const bypass = req.query.fresh !== undefined;
    if (bypass && !catalogueCache(req, res)) return;
    const { body, cacheable, status = 200 } = await relatedStays.relatedFor(req.params.id);
    if (!bypass && cacheable && status === 200) catalogueCache(req, res);
    return res.status(status).json(body);
  } catch (error) {
    console.error("related stays error:", error && error.message);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

exports.getPropertyById = async (req, res) => {
  try {
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log(req.params.id);
    }
    const property = await ListingProperty.findById(req.params.id).populate({
      path: "host",
      model: "User",
      select: SAFE_HOST_SELECT,
    });
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("si", property);
    }
    if (!property) {
      return res.status(404).json({ message: "Property not found" });
    }

    // A public listing reads exactly as before, for everyone. One that is not
    // public (draft, in review, delisted, banned) keeps its detail for its
    // host and active admins; a confirmed, paid guest gets the operational
    // view; everyone else the stub (docs/listing-visibility.md). The caller
    // was resolved by authMiddleware.soft — a stale token is anonymous here.
    if (isPublicListing(property)) {
      return res.status(200).json({ success: true, data: sanitizeProperty(property) });
    }
    // (the caller is resolved only here — authMiddleware.soft is lazy)
    const resolved = await resolveListingAccess(property, await authMiddleware.softActor(req));
    const { access } = resolved;
    const data = access === "owner" || access === "admin" ? sanitizeProperty(property) : nonPublicView(property, resolved);
    res.status(200).json({ success: true, data, access });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /properties/active/:hostId — the host dashboard's own live listings.
// The host themself (and an active admin) read them as before; any other
// signed-in user used to get another host's raw documents — now the public
// cards only.
exports.getActivePropertyById = async (req, res) => {
  try {
    const hostId = req.params.id;
    const actor = req.actor || null;
    if (authz.isAdmin(actor) || (actor && actor.kind === "user" && String(actor.id) === String(hostId))) {
      const property = await ListingProperty.find({ host: hostId, status: "active" });
      return res.status(200).json({ success: true, data: property });
    }
    const cards = await ListingProperty.find(publicListingFilter({ host: hostId }))
      .select(CARD_PROJECTION)
      .select(CARD_MASK_CONTEXT)
      .sort({ createdAt: -1, _id: -1 })
      .limit(50)
      .lean();
    res.status(200).json({ success: true, data: sanitizeProperties(cards) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
exports.getAllActiveProperty = async (req, res) => {
  try {
    const hostId = req.params.id;

    const filter = {
      status: "active",
    };

    const property = await ListingProperty.find(filter);

    if (!property) {
      return res.status(404).json({ message: "Property not found" });
    }
    res.status(200).json({ success: true, data: property });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// exports.getFilterActivePropertyById = async (req, res) => {
//   try {
//     const hostId = req.params.id;
//     const { search, placeType, propertyType } = req.query;
//     if (process.env.NEXT_PUBLIC_ENV === "dev") {
//       console.log("nand", search);
//     }
//     const filter = {
//       host: hostId,
//       status: "active",
//     };

//     if (placeType && placeType != "all") {
//       filter.placeType = placeType;
//     }
//     if (propertyType && propertyType != "all") {
//       filter.propertyType = propertyType;
//     }

//     let property = await ListingProperty.find(filter).populate("host");

//     if (!property) {
//       return res.status(404).json({ message: "Property not found" });
//     }
//     if (process.env.NEXT_PUBLIC_ENV === "dev") {
//       console.log("abc", property);
//     }
//     if (search) {
//       const s = search.toLowerCase();
//       property = property.filter(
//         (b) =>
//           b.title?.toLowerCase().includes(s) ||
//           b.address?.district?.toLowerCase().includes(s) ||
//           b.address?.city?.toLowerCase().includes(s) ||
//           b.address?.state?.toLowerCase().includes(s) ||
//           b.address?.pincode?.toLowerCase().includes(s)
//       );
//     }
//     res.status(200).json({ success: true, data: property });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// };

exports.getFilterActivePropertyById = async (req, res) => {
  try {
    const hostId = new mongoose.Types.ObjectId(req.params.id);
    const { search, placeType, propertyType } = req.query;

    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 10;
    const skip = (page - 1) * limit;
    // Execute all database queries in parallel for better performance
    const [hostDetails, kycDetails, total, active, inactive, properties] =
      await Promise.all([
        // 1. Fetch host details from User table
        User.findOne(
          { _id: hostId },
          { password: 0 }, // Exclude sensitive fields
        ),

        // 2. Fetch all KYC data from KycHostData table
        kycHostForm.find({ hostId: hostId }, { __v: 0 }),
        ListingProperty.countDocuments({
          host: hostId,
          status: { $in: ["active", "inactive"] },
        }),
        ListingProperty.countDocuments({
          host: hostId,
          status: { $in: ["active"] },
        }),
        ListingProperty.countDocuments({
          host: hostId,
          status: { $in: ["inactive"] },
        }),
        // 3. Fetch properties with filters
        (async () => {
          // Build property filter
          const propertyFilter = {
            host: hostId,
            status: { $in: ["active", "inactive"] },
          };

          // Apply optional filters
          if (placeType && placeType !== "all") {
            propertyFilter.placeType = placeType;
          }

          if (propertyType && propertyType !== "all") {
            propertyFilter.propertyType = propertyType;
          }

          // Build search filter if provided
          let searchFilter = {};
          if (search) {
            const regex = new RegExp(search, "i");
            searchFilter = {
              $or: [
                { title: regex },
                { "address.district": regex },
                { "address.city": regex },
                { "address.state": regex },
                { "address.pincode": regex },
              ],
            };
          }

          // Combine filters
          const finalFilter = {
            ...propertyFilter,
            ...(Object.keys(searchFilter).length > 0 && searchFilter),
          };

          return await ListingProperty.find(finalFilter)
            .limit(limit)
            .skip(skip)
            .populate({
              path: "host",
              select: "-password -otp -otpRetries -lockUntil -tokenVersion",
            })
            .lean();
        })(),
      ]);

    // Validate host exists
    if (!hostDetails) {
      return res.status(404).json({
        success: false,
        message: "Host not found",
      });
    }

    const totalPages = Math.ceil(total / limit);

    res.status(200).json({
      success: true,
      totalPages,
      resultsPerPage: limit,
      hostProfile: hostDetails,
      kycData: kycDetails,
      properties: properties,
      stats: {
        totalProperties: total,
        activeProperties: active,
        inactiveProperties: inactive,
        kycCount: kycDetails.length,
      },
    });
  } catch (error) {
    console.error("Error in getFilterActivePropertyById:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch host data",
      error: error.message,
    });
  }
};

exports.createProperty = async (req, res) => {
  try {
    const property = new Property(req.body);
    const savedProperty = await property.save();
    res.status(201).json(savedProperty);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

exports.updateProperty = async (req, res) => {
  try {
    const property = await Property.findByIdAndUpdate(req.params.id, req.body, {
      new: true,
    });
    if (!property) {
      return res.status(404).json({ message: "Property not found" });
    }
    res.status(200).json(property);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

// DELETE /properties/admin/:id — admin deletes a pending listing.
exports.adminDeleteListing = async (req, res) => {
  const authz = require("../middleware/authz");
  const listingDeletion = require("../services/listingDeletion");
  try {
    const actor = await authz.resolveActor(req);
    if (!authz.isAdmin(actor)) return authz.forbid(res, "Admin access required");
    const { snapshot, outcome } = await listingDeletion.deletePendingListing({ listingId: req.params.id, actorId: actor.id });
    return res.status(200).json({
      success: true,
      message: "Listing deleted",
      data: { _id: snapshot.id, title: snapshot.title, photosRemoved: outcome.photosRemoved, photosSkipped: outcome.photosSkipped, photosFailed: outcome.photosFailed },
    });
  } catch (err) {
    if (err && err.refused) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message, statusCode: err.status, ...err.extra });
    }
    console.error("adminDeleteListing error", err && err.message);
    return res.status(503).json({ success: false, code: "DELETE_UNAVAILABLE", message: "The listing could not be deleted right now. Nothing was changed — please try again.", statusCode: 503 });
  }
};

// DELETE /properties/host/:id — a host deletes its own draft ("incomplete")
// or withdraws its own pending submission ("processing"); the same fail-safe
// service as the admin deletion (blockers, one transaction, photo cleanup,
// audit row with actorKind "host").
exports.hostDeleteListing = async (req, res) => {
  const authz = require("../middleware/authz");
  const listingDeletion = require("../services/listingDeletion");
  try {
    const actor = await authz.resolveActor(req);
    if (!actor || actor.kind !== "user") return authz.forbid(res, "Sign in as the listing's host");
    const { snapshot, outcome } = await listingDeletion.deleteOwnListing({ listingId: req.params.id, hostId: actor.id });
    return res.status(200).json({
      success: true,
      message: "Listing deleted",
      data: { _id: snapshot.id, title: snapshot.title, photosRemoved: outcome.photosRemoved, photosSkipped: outcome.photosSkipped, photosFailed: outcome.photosFailed },
    });
  } catch (err) {
    if (err && err.refused) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message, statusCode: err.status, ...err.extra });
    }
    console.error("hostDeleteListing error", err && err.message);
    return res.status(503).json({ success: false, code: "DELETE_UNAVAILABLE", message: "The listing could not be deleted right now. Nothing was changed — please try again.", statusCode: 503 });
  }
};

// exports.deleteProperty = async (req, res) => {
//   try {
//     const { id } = req.params; // listing ID

//     // const propertyData = await ListingProperty.findById(id);
//     // const host = await User.findById(propertyData?.host);

//     const property = await ListingProperty.findByIdAndDelete(
//       req.params.id
//     ).populate("host");
//     if (!property) {
//       process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("deleteProperty", "No property found");
// }

//       return res.status(404).json({ message: "Property not found" });
//     }

//     const hostName = changeToUpperCase(
//       property.host.firstName + " " + property.host.lastName
//     );
//     const params = {
//       hostName: hostName,
//       propertyId: property._id,
//       propertyTitle: property.title,
//       city: property.address.city,
//       state: property.address.state,
//       deleteDate: new Date().toLocaleDateString(),
//     };
//     const adminEmail = "admin@majesticescape.in";
//     await sendEmail(host.email, 29, params);
//     await sendEmail(adminEmail, 44, params);

//     const hostId = await res
//       .status(200)
//       .json({ message: "Property deleted successfully" });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// };

// exports.deleteHostProperty = async (req, res) => {
//   try {
//     const { id } = req.params; // listing ID

//     const propertyData = await ListingProperty.findById(id);
//     const host = await User.findById(propertyData?.host);

//     const property = await ListingProperty.findByIdAndDelete(req.params.id);
//     if (!property) {
//       process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log("deleteProperty", "No property found");
// }

//       return res.status(404).json({ message: "Property not found" });
//     }

//     const hostName = host?.firstName + " " + host?.lastName;
//     const params = { hostName: hostName };
//     const adminEmail = "admin@majesticescape.in";
//     await sendEmail(host.email, 29, params);
//     await sendEmail(adminEmail, 44, params);

//     const hostId = await res
//       .status(200)
//       .json({ message: "Property deleted successfully" });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// };

exports.createListingProperty = async (req, res) => {
  try {
    const propertyData = authz.isAdmin(req.actor) ? { ...req.body } : stripHostImmutableFields(req.body);
    // moderation ban / delist provenance are never set on creation
    delete propertyData.ban;
    delete propertyData.delist;
    const user = await User.findOne({ email: req.body.hostEmail });
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("xmennn", propertyData);
    }

    if (!user) {
      return res.status(404).json({ message: "Host not found" });
    }
    // Contact lock-down: public text may not carry contact details or the exact address
    const policy = checkListingWrite(null, propertyData);
    if (!policy.ok) return refusePublicText(res, policy);
    const images = checkListingImages(null, propertyData);
    if (!images.ok) return refuseImages(res, images);

    const property = new ListingProperty({
      ...propertyData,
      // _id: new mongoose.Types.ObjectId(),
      host: user._id,
      // stripped from a host body above; the copy the admin list shows is the account's
      hostEmail: user.email,
      status: "incomplete",
    });

    await property.save();
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log(property);
    }
    res.status(201).json(property);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};
exports.adminUpdateListingProperty = async (req, res) => {
  try {
    const { id } = req.params;
    const { submit, status } = req.query;

    const before = await ListingProperty.findById(id).select(`status ${LISTING_TEXT_SELECT}`).lean();
    // Contact lock-down applies to admin edits too: admin visibility is not a
    // licence to publish contact details or the exact address.
    const policy = checkListingWrite(before, req.body);
    if (!policy.ok) return refusePublicText(res, policy);
    const images = checkListingImages(before, req.body);
    if (!images.ok) return refuseImages(res, images);
    // status / host / ban / delist follow the publish rules
    // (services/listingPublish.js) — an echoed value is ignored.
    try {
      await listingPublish.applyAdminListingPatch(id, req.body);
    } catch (err) {
      if (err instanceof listingPublish.PublishError) return publishRefusal(res, err);
      throw err;
    }
    const property = await ListingProperty.findById(id).populate({ path: "host", select: HOST_CONTACT_SELECT });
    if (!property) {
      return res
        .status(404)
        .json({ message: "Property not found or unauthorized to update" });
    }
    // PUBLIC_CHANGE only when the listing was or is publicly visible.
    if ((before && before.status === "active") || property.status === "active") {
      await afterCommit("admin-update notify", () => notifyListingChanged([id], "admin-update"));
    }
    // if (property.host.kyc === true) {
    //   property.kycStatus = "completed";
    //   await property.save();
    // }
    // if (property.host.bank === true) {
    //   property.bankDetails = true;
    //   await property.save();
    // }
    const host = property.host.firstName + " " + property.host.lastName;
    const params = {
      hostName: host,
      propertyTitle: property.title,
      city: property.address.city,
      state: property.address.state,
      propertyId: property._id,
      createdAt: new Date(property.createdAt).toLocaleDateString(),
      updatedAt: new Date(property.updatedAt).toLocaleDateString(),
    };

    const hostEmail = property.hostEmail;
    const newStatus = property.status;

    res.status(200).json(property);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};
// Photos a host removed from a listing are deleted from storage once the
// saved listing no longer uses them — and only when no other listing or
// profile references them (services/listingDeletion.js#cleanupPhotos). The
// page used to delete a photo the moment it was removed, before the listing
// was saved: an abandoned edit left a broken photo on the live listing.
// Best effort: a cleanup failure never fails the host's save.
async function cleanupRemovedPhotos(beforePhotos, afterPhotos) {
  try {
    const storage = require("../services/storage");
    const keyOf = (url) => storage.masterKeyOf(storage.keyFromUrl(url));
    const kept = new Set((afterPhotos || []).map(keyOf).filter(Boolean));
    const removed = [...new Set((beforePhotos || []).map(keyOf))].filter((k) => k && !kept.has(k) && !storage.isProtectedKey(k));
    if (removed.length) await require("../services/listingDeletion").cleanupPhotos(removed);
  } catch (err) {
    console.error("listing photo cleanup failed", err && err.message);
  }
}

exports.updateListingProperty = async (req, res) => {
  try {
    const { id } = req.params;
    const { submit, status } = req.query;
    // const user = await User.findOne({ email: req.body.hostEmail });
    // if (!user) {
    //   return res.status(404).json({ message: "Host not found" });
    // }
    // if (process.env.NEXT_PUBLIC_ENV === "dev") {
    //   console.log("jjj", req.body._id);
    // }

    const before = await ListingProperty.findById(id).select(`status ${LISTING_TEXT_SELECT}`).lean();
    if (!before) {
      return res.status(404).json({ message: "Property not found or unauthorized to update" });
    }
    const isAdmin = authz.isAdmin(req.actor);
    const patch = isAdmin ? { ...req.body } : stripHostImmutableFields(req.body);
    if (!isAdmin) {
      // The delist provenance belongs to the delist / relist routes. An echoed
      // status is not a change — and must never write "active" back over a
      // ban or delist that landed after the wizard loaded the listing.
      delete patch.delist;
      if (patch.status !== undefined && patch.status === before.status) delete patch.status;
    }
    if (!isAdmin && patch.status !== undefined && !HOST_SETTABLE_STATUSES.includes(patch.status)) {
      return res.status(403).json({
        success: false,
        code: "LISTING_STATUS_NOT_ALLOWED",
        message: "A listing goes live only after admin review; use delist / reactivate for the other changes",
        statusCode: 403,
      });
    }
    // Contact lock-down: judged on the resulting listing (existing + patch),
    // so a number split across fields or across saves is refused too.
    const policy = checkListingWrite(before, patch);
    if (!policy.ok) return refusePublicText(res, policy);
    const images = checkListingImages(before, patch);
    if (!images.ok) return refuseImages(res, images);
    let property;
    if (isAdmin) {
      try {
        await listingPublish.applyAdminListingPatch(id, patch);
      } catch (err) {
        if (err instanceof listingPublish.PublishError) return publishRefusal(res, err);
        throw err;
      }
      property = await ListingProperty.findById(id).populate({ path: "host", select: HOST_CONTACT_SELECT });
    } else {
      // Ownership is part of the write (the route's check ran earlier; the
      // listing may have changed hands since), and a status change only
      // applies to the state the host saw.
      const filter = { _id: id, host: req.actor.id };
      if (patch.status !== undefined) filter.status = before.status;
      property = await ListingProperty.findOneAndUpdate(
        filter,
        { $set: patch },
        { new: true, runValidators: true },
      ).populate({ path: "host", select: HOST_CONTACT_SELECT });
      if (!property && (await ListingProperty.exists({ _id: id, host: req.actor.id }))) {
        return res.status(409).json({ success: false, code: "LISTING_CHANGED", message: "The listing changed meanwhile. Reload and try again.", statusCode: 409 });
      }
    }

    if (!property) {
      return res
        .status(404)
        .json({ message: "Property not found or unauthorized to update" });
    }
    // The wizard PUTs on every step of a draft; only a listing that was or
    // is publicly visible purges the catalogue caches.
    if ((before && before.status === "active") || property.status === "active") {
      await notifyListingChanged([id], "host-update");
    }
    if (Array.isArray(patch.photos)) await cleanupRemovedPhotos(before.photos, property.photos);
    if (property.host.kyc === true) {
      property.kycStatus = "completed";
      await property.save();
    }
    if (property.host.bank === true) {
      property.bankDetails = true;
      await property.save();
    }
    const host = property.host.firstName + " " + property.host.lastName;
    const params = {
      hostName: host,
      propertyTitle: property.title,
      city: property.address.city,
      state: property.address.state,
      propertyId: property._id,
      createdAt: new Date(property.createdAt).toLocaleDateString(),
      updatedAt: new Date(property.updatedAt).toLocaleDateString(),
    };

    if (submit) {
      if (status == "active") {
        await Promise.all(
          adminEmail.map((email) => sendEmail(email.trim(), 51, params)),
        );
      } else {
        await Promise.all(
          adminEmail.map((email) => sendEmail(email.trim(), 50, params)),
        );
      }
    }

    const newStatus = property.status;
    if (status == "inactive") {
      await agenda
        .create("sendPropertyReminderEmail", {
          // the recipient is resolved from the listing when the job runs
          newStatus,
          host,
          propertyId: property._id.toString(),
        })
        .unique({
          name: "sendPropertyReminderEmail",
          "data.propertyId": property._id.toString(),
        })
        .schedule("24 hours")
        .save();
    }
    // await agenda.schedule(`24 hours`, "sendPropertyReminderEmail", {
    //   status,
    //   hostEmail,
    //   host,
    // });
    res.status(200).json(property);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

exports.updateKycProperty = async (req, res) => {
  try {
    const { id } = req.params;
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("enre", id);
    }
    const property = await ListingProperty.updateMany(
      { host: id },
      { $set: { kycStatus: "completed" } },
    ).populate("host");

    if (!property) {
      return res
        .status(404)
        .json({ message: "Property not found or unauthorized to update" });
    }

    res.status(200).json(property);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};
exports.getUserPropertyListings = async (req, res) => {
  const { userEmail } = req.params;
  if (process.env.NEXT_PUBLIC_ENV === "dev") {
    console.log("userEmail", userEmail);
  }
  const { page = 1, limit = 10 } = req.query;

  try {
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // The host's own portfolio (route: the caller's own e-mail, or an admin):
    // by account id — a listing reassigned away must leave it, one reassigned
    // here must appear — e-mail only for legacy rows without a host id.
    const actor = req.actor || null;
    let email = userEmail;
    try { email = decodeURIComponent(userEmail); } catch { /* as sent */ }
    const hostId = actor && actor.kind === "user" && !authz.isAdmin(actor) ? actor.id : await hostIdForEmail(email);
    const query = ownedListingsFilter({ hostId, email, legacyByEmail: authz.isAdmin(actor) });
    const [listings, totalListings] = await Promise.all([
      ListingProperty.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate("host", "firstName lastName email"),
      ListingProperty.countDocuments(query),
    ]);

    const totalPages = Math.ceil(totalListings / parseInt(limit));

    const response = {
      listings,
      currentPage: parseInt(page),
      totalPages,
      totalListings,
      hasNextPage: parseInt(page) < totalPages,
      hasPrevPage: parseInt(page) > 1,
    };

    res.status(200).json(response);
  } catch (error) {
    console.error("Error fetching user property listings:", error);
    res.status(500).json({
      message: "Error fetching property listings",
      error: error.message,
    });
  }
};

exports.getPropertyListings = async (req, res) => {
  if (process.env.NEXT_PUBLIC_ENV === "dev") {
    console.log("getPropertyListings");
  }
  const { page = 1, limit = 10 } = req.query;

  try {
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [listings, totalListings] = await Promise.all([
      ListingProperty.find()
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit)),
      ListingProperty.countDocuments(),
    ]);

    const totalPages = Math.ceil(totalListings / parseInt(limit));

    const response = {
      listings,
      currentPage: parseInt(page),
      totalPages,
      totalListings,
      hasNextPage: parseInt(page) < totalPages,
      hasPrevPage: parseInt(page) > 1,
    };

    res.status(200).json(response);
  } catch (error) {
    console.error("Error fetching user property listings:", error);
    res.status(500).json({
      message: "Error fetching property listings",
      error: error.message,
    });
  }
};
