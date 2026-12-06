// The host reminder (docs/host-calendar-reminder.md): where each of a host's
// stays stands on calendar sync, in one read; and the host's statement that a
// stay is listed only on Majestic Escape.
//
// Nothing here decides how dates are imported, exported or blocked. The states
// come from connections.states() and attention.js, the same rules the host
// panel uses, so the reminder and the panel can never disagree.
//
// Never returns a calendar link, a Majestic link or a token.
const ListingProperty = require("../../models/ListingProperty");
const ExternalCalendar = require("../../models/ExternalCalendar");
const CalendarSyncAck = require("../../models/CalendarSyncAck");
const { ownedListingsFilter } = require("../listingAccess");
const channels = require("./channels");
const connections = require("./connections");
const attention = require("./attention");
const flags = require("./flags");
const journal = require("./journal");
const { background } = require("./util");

const REMINDER_STATUSES = ["processing", "active"]; // submitted for review, or live
// shortcut: the newest 50 stays; the calendar page's picker has the same cap. Page through them if a host ever has more.
const MAX_STAYS = 50;
const NO_ROWS = { conflicts: 0, overlaps: 0 };
// Other sites exportFeed.classifyAgent can name (not "Google Calendar", "Calendar app" or "Other"):
// one of them reading a stay's live Majestic link in the last two days means the stay is still listed there.
const OTHER_SITES = ["Airbnb", "Booking.com", "Agoda", "Vrbo", "MakeMyTrip"];
const STILL_READING_MS = 48 * 3600_000;

function connectionItem(conn, counts, now, paused) {
  const channel = conn.channel || channels.inferChannel(conn.url);
  const label = channels.label(channel);
  const rows = counts.get(String(conn._id)) || NO_ROWS;
  const { inbound, outbound } = connections.states(conn, rows, now);
  const a = attention.attentionOf({ label, inbound, outbound, counts: rows, conn, paused, now });
  return { id: String(conn._id), channel, channelLabel: label, name: conn.name || label, level: a.level, code: a.code, message: a.message, verified: a.verified };
}

// One read for every stay of the host: 1 read of the stays (+ the cached ops
// flag), 1 of their connections and acknowledgements, 1 aggregate of their
// imported rows (skipped when nothing is connected).
async function hostOverview({ actorId, now = new Date() }) {
  const [stays, paused] = await Promise.all([
    ListingProperty.find({ ...ownedListingsFilter({ hostId: actorId }), status: { $in: REMINDER_STATUSES } })
      .select("title status")
      .sort({ createdAt: -1, _id: -1 })
      .limit(MAX_STAYS)
      .lean(),
    flags.syncPaused(),
  ]);
  if (!stays.length) return { paused, needsAction: 0, listings: [] };
  const ids = stays.map((s) => s._id);
  const [conns, acks] = await Promise.all([
    ExternalCalendar.find({ propertyId: { $in: ids }, kind: "import", status: { $ne: "disconnected" } })
      .select("propertyId channel name url status sync export secret lastFetched createdAt")
      .lean(),
    CalendarSyncAck.find({ _id: { $in: ids } }).select("_id").lean(),
  ]);
  const counts = conns.length ? await connections.rowCountsFor(ids, now, conns.map((c) => c._id)) : new Map();

  const byStay = new Map();
  for (const c of conns) {
    const key = String(c.propertyId);
    if (!byStay.has(key)) byStay.set(key, []);
    byStay.get(key).push(c);
  }
  const acked = new Set(acks.map((a) => String(a._id)));
  const connected = []; // acknowledged, yet a site is connected: the host evidently lists elsewhere
  const listings = stays.map((s) => {
    const key = String(s._id);
    const items = (byStay.get(key) || []).sort((a, b) => String(a._id).localeCompare(String(b._id))).map((c) => connectionItem(c, counts, now, paused));
    if (items.length && acked.has(key)) connected.push(s._id);
    const onlyHere = !items.length && acked.has(key);
    return { id: key, title: s.title || "", status: s.status, state: attention.listingState(items.map((i) => i.level), onlyHere), onlyHere, connections: items };
  });
  // only statements older than this read: one made while this was running (the host disconnected and said it again) stays
  if (connected.length) background(CalendarSyncAck.deleteMany({ _id: { $in: connected }, at: { $lt: now } }), "clear acknowledgements of connected stays");
  return { paused, needsAction: listings.filter((l) => l.state !== "PROTECTED" && l.state !== "ONLY_HERE").length, listings };
}

// The host's statement about ONE stay. The caller has already checked that the
// actor is its host (an admin cannot make this statement for a host).
async function setOnlyHere({ listing, actorId, onlyHere, now = new Date() }) {
  if (!onlyHere) {
    const res = await CalendarSyncAck.deleteOne({ _id: listing._id });
    if (res.deletedCount) await journal.record([{ type: "only_here_cleared", propertyId: listing._id, actorId }]);
    return { onlyHere: false };
  }
  if (await ExternalCalendar.exists({ propertyId: listing._id, kind: "import", status: { $ne: "disconnected" } })) {
    throw new connections.ConnError(409, "HAS_CONNECTIONS", "This stay already has a connected site. Disconnect it first if you no longer list it there.");
  }
  // The evidence contradicts the statement: a named site read this stay's Majestic link (a disconnected
  // site whose link is still on, or an old Majestic-only feed) within two days. Stopping the link is the way out.
  const reader = await ExternalCalendar.findOne({ propertyId: listing._id, secret: { $type: "string" }, "export.lastServedAgent": { $in: OTHER_SITES }, "export.lastServedAt": { $gte: new Date(now.getTime() - STILL_READING_MS) } })
    .select("kind export.lastServedAgent")
    .lean();
  if (reader) {
    const site = reader.export.lastServedAgent;
    // the way out differs: a disconnected site's link has a "Stop link" button; an older Majestic-only feed is removed in the other site
    const message =
      reader.kind === "export"
        ? `${site} was still reading your older Majestic calendar link in the last two days, so this stay may still be listed there. Connect ${site} so its calendar is synced, or remove the older link from ${site} first if you no longer list the stay there.`
        : `${site} was still reading your Majestic calendar link in the last two days, so this stay may still be listed there. Connect ${site} again, or stop its Majestic link first if you no longer list the stay there.`;
    throw new connections.ConnError(409, "LINK_IN_USE", message);
  }
  try {
    // $setOnInsert: asking again keeps the first answer and its time.
    const res = await CalendarSyncAck.updateOne({ _id: listing._id }, { $setOnInsert: { hostId: actorId, at: now } }, { upsert: true });
    if (res.upsertedCount) await journal.record([{ type: "only_here_confirmed", propertyId: listing._id, actorId }]);
  } catch (err) {
    // two identical requests at once: the other one inserted first, same result
    if (!(err && err.code === 11000)) throw err;
  }
  return { onlyHere: true };
}

module.exports = { hostOverview, setOnlyHere, REMINDER_STATUSES, MAX_STAYS };
