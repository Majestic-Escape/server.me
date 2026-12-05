// Real-looking OTA calendar files (Airbnb, Booking.com, timed events in
// several zones, cancelled / blocked / tentative / transparent, a recurring
// block) read by both iCal parsers in this repo:
//   - services/calendarSync/icsReader.js, the production reader (every import);
//   - node-ical, a dev-only independent parser (syncguard-export.test.js reads
//     Majestic's own feed with it). Nothing in production loads node-ical.
// node-ical moved from 0.20.1 (removed from the npm registry) to a registry
// release in 2026-12; this file passed on both versions, under TZ=UTC and
// TZ=Asia/Kolkata. Pure: no database, no network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const nodeIcal = require("node-ical");
const { parseIcs } = require("../../services/calendarSync/icsReader");

const NOW = new Date("2026-12-05T06:00:00Z");
const crlf = (s) => s.replace(/\r?\n/g, "\r\n");

const FIXTURES = {
  AIRBNB: crlf(`BEGIN:VCALENDAR
PRODID:-//Airbnb Inc//Hosting Calendar 1.0//EN
CALSCALE:GREGORIAN
VERSION:2.0
BEGIN:VEVENT
DTEND;VALUE=DATE:20261223
DTSTART;VALUE=DATE:20261220
DTSTAMP:20261205T061512Z
UID:1418fb94e984-8f2b4f0a5e1c7d3a9b6e2f4c8d0a1b3e@airbnb.com
DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/d
 etails/HMQ4XK2P8R\\nPhone Number (Last 4 Digits): 4821
SUMMARY:Reserved
END:VEVENT
BEGIN:VEVENT
DTEND;VALUE=DATE:20261226
DTSTART;VALUE=DATE:20261224
DTSTAMP:20261205T061512Z
UID:7f662ec65913-1c9e3d5b7a2f4e6c8b0d1f3a5c7e9b2d@airbnb.com
SUMMARY:Airbnb (Not available)
END:VEVENT
BEGIN:VEVENT
DTEND;VALUE=DATE:20270601
DTSTART;VALUE=DATE:20270105
DTSTAMP:20261205T061512Z
UID:7f662ec65913-4d6f8b0a2c4e6a8c0e2b4d6f8a0c2e4b@airbnb.com
SUMMARY:Airbnb (Not available)
END:VEVENT
END:VCALENDAR
`),
  BOOKING_COM: crlf(`BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//admin.booking.com//NONSGML Booking.com Calendar//EN
CALSCALE:GREGORIAN
METHOD:PUBLISH
BEGIN:VEVENT
UID:6f1c2a0e9b8d7c6a5f4e3d2c1b0a9f8e@booking.com
DTSTAMP:20261205T061500Z
DTSTART;VALUE=DATE:20261227
DTEND;VALUE=DATE:20261230
SUMMARY:CLOSED - Not available
END:VEVENT
BEGIN:VEVENT
UID:0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e@booking.com
DTSTAMP:20261205T061500Z
DTSTART;VALUE=DATE:20270214
DTEND;VALUE=DATE:20270215
SUMMARY:CLOSED - Not available
END:VEVENT
END:VCALENDAR
`),
  // Google / Outlook / channel-manager style timed events in several zones
  TIMED: crlf(`BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Google Inc//Google Calendar 70.9054//EN
CALSCALE:GREGORIAN
METHOD:PUBLISH
X-WR-TIMEZONE:Asia/Kolkata
BEGIN:VTIMEZONE
TZID:Asia/Kolkata
X-LIC-LOCATION:Asia/Kolkata
BEGIN:STANDARD
TZOFFSETFROM:+0530
TZOFFSETTO:+0530
TZNAME:IST
DTSTART:19700101T000000
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
DTSTART;TZID=Asia/Kolkata:20261228T140000
DTEND;TZID=Asia/Kolkata:20261230T110000
DTSTAMP:20261205T061500Z
UID:3k9v2m7q1x5c8b4n6z0p@google.com
STATUS:CONFIRMED
SUMMARY:Blocked
TRANSP:OPAQUE
END:VEVENT
BEGIN:VEVENT
DTSTART:20261231T200000Z
DTEND:20270102T050000Z
DTSTAMP:20261205T061500Z
UID:utc-new-year@channel.example
SUMMARY:Reserved
END:VEVENT
BEGIN:VEVENT
DTSTART;TZID=Europe/London:20270110T150000
DTEND;TZID=Europe/London:20270112T100000
DTSTAMP:20261205T061500Z
UID:london-guest@channel.example
SUMMARY:Booked
END:VEVENT
BEGIN:VEVENT
DTSTART;TZID=India Standard Time:20270120T140000
DTEND;TZID=India Standard Time:20270121T110000
DTSTAMP:20261205T061500Z
UID:outlook-windows-zone@channel.example
SUMMARY:Busy
END:VEVENT
END:VCALENDAR
`),
  STATUSES: crlf(`BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Channel Manager//iCal Export 2.1//EN
BEGIN:VEVENT
UID:cancelled-stay@channel.example
DTSTAMP:20261205T061500Z
DTSTART;VALUE=DATE:20270301
DTEND;VALUE=DATE:20270304
STATUS:CANCELLED
SUMMARY:Reserved
END:VEVENT
BEGIN:VEVENT
UID:owner-block@channel.example
DTSTAMP:20261205T061500Z
DTSTART;VALUE=DATE:20270310
DTEND;VALUE=DATE:20270312
STATUS:CONFIRMED
SUMMARY:Blocked
END:VEVENT
BEGIN:VEVENT
UID:tentative-hold@channel.example
DTSTAMP:20261205T061500Z
DTSTART;VALUE=DATE:20270315
DTEND;VALUE=DATE:20270316
STATUS:TENTATIVE
SUMMARY:Hold
END:VEVENT
BEGIN:VEVENT
UID:free-note@channel.example
DTSTAMP:20261205T061500Z
DTSTART;VALUE=DATE:20270320
DTEND;VALUE=DATE:20270321
TRANSP:TRANSPARENT
SUMMARY:Cleaning note
END:VEVENT
BEGIN:VEVENT
UID:weekly-maintenance@channel.example
DTSTAMP:20261205T061500Z
DTSTART;VALUE=DATE:20270401
DTEND;VALUE=DATE:20270402
RRULE:FREQ=WEEKLY;COUNT=3
EXDATE;VALUE=DATE:20270408
SUMMARY:Not available
END:VEVENT
END:VCALENDAR
`),
};
const CHANNEL = { AIRBNB: "AIRBNB", BOOKING_COM: "BOOKING_COM", TIMED: "GENERIC_ICAL", STATUSES: "GENERIC_ICAL" };

// What production blocks: [key, first night, checkout day (exclusive), status, transparent, summary hint].
const NIGHTS = {
  AIRBNB: [
    ["1418fb94e984-8f2b4f0a5e1c7d3a9b6e2f4c8d0a1b3e@airbnb.com", "2026-12-20", "2026-12-23", "confirmed", false, "reserved"],
    ["7f662ec65913-1c9e3d5b7a2f4e6c8b0d1f3a5c7e9b2d@airbnb.com", "2026-12-24", "2026-12-26", "confirmed", false, "blocked"],
    ["7f662ec65913-4d6f8b0a2c4e6a8c0e2b4d6f8a0c2e4b@airbnb.com", "2027-01-05", "2027-06-01", "confirmed", false, "blocked"],
  ],
  BOOKING_COM: [
    ["0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e@booking.com", "2027-02-14", "2027-02-15", "confirmed", false, "blocked"],
    ["6f1c2a0e9b8d7c6a5f4e3d2c1b0a9f8e@booking.com", "2026-12-27", "2026-12-30", "confirmed", false, "blocked"],
  ],
  // Timed events block every IST night they touch (checkout at noon IST):
  // 01:30 IST Jan 1 is still the night of Dec 31; 10:00 London Jan 12 is 15:30 IST, so the night of Jan 12 too.
  TIMED: [
    ["3k9v2m7q1x5c8b4n6z0p@google.com", "2026-12-28", "2026-12-30", "confirmed", false, "unknown"],
    ["london-guest@channel.example", "2027-01-10", "2027-01-13", "confirmed", false, "unknown"],
    ["outlook-windows-zone@channel.example", "2027-01-20", "2027-01-21", "confirmed", false, "unknown"],
    ["utc-new-year@channel.example", "2026-12-31", "2027-01-02", "confirmed", false, "unknown"],
  ],
  STATUSES: [
    ["cancelled-stay@channel.example", "2027-03-01", "2027-03-04", "cancelled", false, "unknown"],
    ["free-note@channel.example", "2027-03-20", "2027-03-21", "confirmed", true, "unknown"],
    ["owner-block@channel.example", "2027-03-10", "2027-03-12", "confirmed", false, "unknown"],
    ["tentative-hold@channel.example", "2027-03-15", "2027-03-16", "tentative", false, "unknown"],
    ["weekly-maintenance@channel.example#2027-04-01", "2027-04-01", "2027-04-02", "confirmed", false, "unknown"],
    ["weekly-maintenance@channel.example#2027-04-15", "2027-04-15", "2027-04-16", "confirmed", false, "unknown"], // Apr 8 is an EXDATE
  ],
};

test("production reader: exact nights, status and hints for every fixture", () => {
  for (const [name, text] of Object.entries(FIXTURES)) {
    const r = parseIcs(text, { now: NOW, channel: CHANNEL[name] });
    assert.deepEqual(
      r.events.map((e) => [e.key, e.startDay, e.endDay, e.status, e.transparent, e.summaryKind]),
      NIGHTS[name],
      name,
    );
    assert.deepEqual(r.unreadableUids, [], name);
    assert.equal(r.stats.unknownTz, 0, name);
  }
});

const pad = (n) => String(n).padStart(2, "0");
// node-ical keeps a DATE value as local midnight of the process zone, so the calendar date is read with local getters.
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const vevents = (text) => Object.values(nodeIcal.sync.parseICS(text)).filter((v) => v.type === "VEVENT");

test("node-ical agrees: UIDs, all-day dates, exact instants, zones, status, transparency, unfolded text", () => {
  for (const [name, text] of Object.entries(FIXTURES)) {
    const ours = new Map(NIGHTS[name].filter((n) => !n[0].includes("#")).map((n) => [n[0], n]));
    const theirs = vevents(text).filter((v) => !v.rrule);
    assert.deepEqual(theirs.map((v) => v.uid).sort(), [...ours.keys()].sort(), name);
    for (const v of theirs.filter((x) => x.datetype === "date")) {
      const [, start, end, status] = ours.get(v.uid);
      assert.deepEqual([localDay(v.start), localDay(v.end), v.start.dateOnly, v.end.dateOnly], [start, end, true, true], v.uid);
      assert.equal((v.status || "CONFIRMED").toLowerCase(), status, v.uid);
    }
  }
  const timed = Object.fromEntries(vevents(FIXTURES.TIMED).map((v) => [v.uid, [v.datetype, v.start.toISOString(), v.end.toISOString(), v.start.tz, v.summary]]));
  assert.deepEqual(timed, {
    "3k9v2m7q1x5c8b4n6z0p@google.com": ["date-time", "2026-12-28T08:30:00.000Z", "2026-12-30T05:30:00.000Z", "Asia/Kolkata", "Blocked"],
    "utc-new-year@channel.example": ["date-time", "2026-12-31T20:00:00.000Z", "2027-01-02T05:00:00.000Z", "Etc/UTC", "Reserved"],
    "london-guest@channel.example": ["date-time", "2027-01-10T15:00:00.000Z", "2027-01-12T10:00:00.000Z", "Europe/London", "Booked"],
    "outlook-windows-zone@channel.example": ["date-time", "2027-01-20T08:30:00.000Z", "2027-01-21T05:30:00.000Z", "Asia/Calcutta", "Busy"],
  });
  const st = Object.fromEntries(vevents(FIXTURES.STATUSES).map((v) => [v.uid, v]));
  assert.equal(st["cancelled-stay@channel.example"].status, "CANCELLED");
  assert.equal(st["tentative-hold@channel.example"].status, "TENTATIVE");
  assert.equal(st["free-note@channel.example"].transparency, "TRANSPARENT");
  assert.equal(st["owner-block@channel.example"].summary, "Blocked");
  const [reserved] = vevents(FIXTURES.AIRBNB);
  assert.equal(reserved.summary, "Reserved");
  assert.ok(reserved.description.includes("reservations/details/HMQ4XK2P8R\nPhone Number (Last 4 Digits): 4821"), "folded line joined, \\n unescaped");
  assert.deepEqual(vevents(FIXTURES.BOOKING_COM).map((v) => v.summary), ["CLOSED - Not available", "CLOSED - Not available"]);
});

test("node-ical: the recurring block expands to the same three local dates (EXDATE matching is left to our reader)", () => {
  // 0.20.1 keyed this EXDATE one day early under TZ=Asia/Kolkata (docs/syncguard.md D13); production never used it.
  const [weekly] = vevents(FIXTURES.STATUSES).filter((v) => v.rrule);
  assert.equal(weekly.uid, "weekly-maintenance@channel.example");
  assert.equal(weekly.datetype, "date");
  const days = weekly.rrule.between(new Date("2027-03-25T00:00:00Z"), new Date("2027-04-30T00:00:00Z"), true).map(localDay);
  assert.deepEqual(days, ["2027-04-01", "2027-04-08", "2027-04-15"]);
  assert.equal(Object.keys(weekly.exdate || {}).length, 1);
});
