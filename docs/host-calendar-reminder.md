# Host calendar-sync reminder

Design, runbook and evidence for the reminder that keeps hosts syncing their
calendars with the other sites they list on (Airbnb, Booking.com, ...).
Builds on SyncGuard (`docs/syncguard.md`); it changes nothing about how dates
are imported, exported, blocked or released.

## 1. Why

A night sold on Airbnb and on Majestic is a double booking. SyncGuard stops it
when the host has connected the other site, in both directions:

* site -> Majestic: Majestic reads the other site's calendar and blocks those nights;
* Majestic -> site: the other site reads Majestic's private link and blocks ours.

Today nothing tells a host to do this, nothing says whether it works, and a
host who lists only on Majestic cannot say so. Result: unprotected stays.

## 2. Goals, non-goals

Goals

* A friendly reminder on every host dashboard page while a stay that is in
  review or live is not protected.
* It ends only when the stay is protected both ways, or the host confirms the
  stay is listed nowhere else. No "remind me later", no close button.
* One tap from the reminder to the right step (connect a site, finish setup, fix a link).
* A health check: one button checks every connected site right now and says in
  plain words what works, what does not, and what to do; support is one tap away.
* No new polling, no new paid service, no new index. Reading the reminder costs
  four small indexed reads, cached in the browser for 5 minutes.

Non-goals

* No change to sync, booking, ledger, feed or release logic.
* No e-mail / push reminders (the shared Brevo quota is 300 a day).
* No admin screen change, no mobile app change (follow-ups, section 9).
* The host inbox keeps its full-height layout and shows no banner.

Anti-goals (a failure even if it "works")

* A host who did everything right is nagged for ever.
* The reminder hides a real risk (a conflict behind a "stale" label).
* One host can read or change another host's sync state.

## 3. What exists (verified in code, 2026-12-06)

* `GET /calendarSync/properties/:id/connections` returns each connection with
  inbound health (`HEALTHY/DEGRADED/STALE/PARTIAL/BROKEN/NEEDS_ATTENTION/PENDING`),
  outbound state (`ACTIVE/OPENED/QUIET/WAITING/NOT_CONFIRMED`) and `protection`.
* The host panel (`/host/dashboard/calendar`) has the connect wizard, "Check now",
  link replacement, disconnect and release dialogs.
* The outbound state can only see that someone requested the link. A requester
  counts as "in use" only when its User-Agent names a calendar service
  (`exportFeed.classifyAgent`); no OTA documents its fetcher's User-Agent
  (searched 2026-12-06), so an OTA that does not name itself shows `OPENED` for ever.
  The reminder must not nag such a host for ever (section 4.2, rule R7).
* Listing statuses: `incomplete` (draft), `processing` (submitted, in review),
  `active` (live), `inactive` (delisted). "Added" means `processing` or `active`.
* `ownedListingsFilter({ hostId })` is the one definition of "this host's stays".

## 4. Design

### 4.1 Server

| Piece | What |
|---|---|
| `services/calendarSync/attention.js` (new, pure) | `attentionOf(...)` turns one connection's states into `{ level, code, message, verified }`; `listingState(...)` folds a stay's connections. Levels, least to most urgent: `ok < wait < check < finish < fix`. |
| `connections.js` | `states()` extracted from `serialize()` (same rules, one copy); every serialized connection gains `attention`; `list()` gains `onlyHere`; `rowCountsFor(propertyIds, now, connectionIds?)` generalises `rowCounts(id)`; a successful `connect()` ends the stay's acknowledgement. |
| `services/calendarSync/reminder.js` (new) | `hostOverview({ actorId })`, `setOnlyHere(...)`. |
| `models/CalendarSyncAck.js` (new) | `{ _id: <listing id>, hostId, at }`. `_id` is the listing id, so there is one row per stay by construction and no index to create (autoIndex is off in production). |
| `GET /calendarSync/host/overview` | The signed-in host's stays in review or live with their state. Never a calendar URL, a feed link or a token. |
| `POST /calendarSync/properties/:id/only-here` `{ onlyHere: boolean }` | Host only (an admin cannot attest for a host). 409 `HAS_CONNECTIONS` while a site is connected; 409 `LINK_IN_USE` while a named site (Airbnb, Booking.com, Agoda, Vrbo, MakeMyTrip) read a live Majestic link of the stay in the last 48 h (a disconnected site whose link is still on, or an old Majestic-only feed): the evidence contradicts the statement, stopping the link is the way out. Returns the panel data (same shape as the other POSTs). |

Overview cost: 1 read of the host's stays (`host` index, newest 50) together with
the cached (10 s) ops flag; then in parallel 1 read of their active connections
(`propertyId` + `kind` index) and 1 read of their acks (`_id`); then 1 aggregate of
their imported future bookings, narrowed to those connections (connection index),
skipped when nothing is connected. At most 5 operations, measured by a test.
Lazy clean-up: an ack on a stay that has a connection is deleted in the
background (the host evidently lists elsewhere).

### 4.2 Rules (the scenario table)

Per connection (`attentionOf`) the inbound side (R1-R5) and the outbound side
(R6-R10) are judged separately and the more urgent result wins, ties going to the
inbound side (a stale calendar must not hide an unfinished Majestic link). Within a side, first match wins:

| # | Situation | level / code | Shown |
|---|---|---|---|
| R1 | A booking overlaps a Majestic booking or another site's booking | fix / OVERLAP | yes |
| R2 | Inbound `BROKEN` or `NEEDS_ATTENTION` (link reset, 5 failures or 2 with a permanent error such as "not found", mass disappearance) | fix / BROKEN, NEEDS_ATTENTION | yes |
| R3 | Inbound `STALE` (no good check for 3 h) | check / STALE (wait / PAUSED while Majestic's own sync is paused) | yes |
| R4 | Inbound `PENDING` (first read under way) | wait / FIRST_CHECK; check / FIRST_CHECK_LONG after 24 h (the read never happened) | yes, soft, then not |
| R5 | Inbound `DEGRADED` (one failed check, retrying) | ok / RETRYING | no (transient; the panel shows it) |
| R6 | Outbound `NOT_CONFIRMED` / `NOT_SET_UP` | finish / NOT_CONFIRMED | yes |
| R7 | Outbound `OPENED` after the host confirmed and the link was requested after that | ok (not verified) / UNVERIFIED | no. Self-correcting, with a known window: whatever opened the link last counts, so a host opening it in their own browser keeps this quiet for up to 12 h after that visit; with no request for 12 h it becomes `QUIET` (R9) |
| R8 | Outbound `WAITING` for under 24 h since the host confirmed | wait / WAITING | yes, soft |
| R9 | Outbound `WAITING` 24 h or more, `OPENED` without confirmation, `QUIET` | check / WAITING_LONG, OPENED, QUIET | yes |
| R10 | Outbound `ACTIVE`, inbound `HEALTHY` or `PARTIAL` | ok; verified only when both sides are proven (`HEALTHY` and `ACTIVE`) | no |

Per stay (`listingState`): no active connection -> `ONLY_HERE` if acked, else
`SETUP`; otherwise the most urgent connection (`FIX > FINISH > CHECK > WAIT`), or
`PROTECTED`. The banner shows for every stay that is neither `ONLY_HERE` nor `PROTECTED`.

Not in the table on purpose: stays that are `incomplete` or `inactive` (no
reminder); a legacy Majestic-only link without any connection counts as no
connection; `PARTIAL` (some entries unreadable) stays a note in the panel because the host
cannot "fix" it away and a reminder that cannot end is a bug.

### 4.3 Site

* `SyncReminder` in the host dashboard layout, above every page. Stays in the
  tree between pages; one cached query (`staleTime` 5 min, refetch on focus only
  when stale, no timers). One stay: its own copy and buttons. Several: a summary
  with an expandable list. Provider chips start the connect wizard for that site.
* `OnlyHereDialog`: the only way out for an unconnected stay. Needs a ticked
  confirmation per stay.
* Calendar page: `?sync=connect|finish|review` (+ `channel`, `connection`)
  scrolls to the panel and opens the right wizard step, then removes the params.
  The panel gets a "Health check" card and, for an unconnected stay, a
  "Is this stay also listed elsewhere?" card (or the "only on Majestic" note with an undo).
* Health check: runs "Check now" for every connection (the server's 60 s
  per-connection limit applies; a 429 means "just checked"), then renders a
  verdict from the fresh panel data (`attention` per connection), with the next
  step for each problem and a Support Center link.
* Motion: Tailwind `animate-in` / grid-row height transitions, `motion-safe`
  only; a 5 s "All set" confirmation when a stay becomes protected while the
  host is looking. No intervals; the only timer is that one `setTimeout`, cleared on unmount.

### 4.4 Security

* Overview: stays come from `ownedListingsFilter({ hostId: actor.id })`; admin
  and other actors get an empty list. Every id in the answer was read by that filter.
* `only-here`: `ownsListing` guard + an explicit `isListingHost` check; strict
  boolean body; idempotent upsert on `_id` (a duplicate-key race is a success).
* No URL, token, e-mail or guest data in any new response; the new files log nothing.
* Deep-link parameters only choose which dialog to open; the server decides ownership.

## 5. Approaches considered

1. **Banner + deep links into the existing panel (chosen).** Smallest, reuses
   the wizard and its tests, one source of truth for state.
2. Banner that embeds the wizard (connect from any page). More code in the
   layout bundle; duplicates panel state handling. Rejected.
3. Server e-mail reminders. Costs the shared 300-a-day Brevo quota. Rejected.
4. Browser-only dismissal (localStorage). Does not follow the host across
   devices and cannot be audited. Rejected for the "only on Majestic" answer.

## 6. Calls I made (the owner can change these)

* Reminder statuses: `processing` and `active`.
* R7: an unnamed requester after the host's confirmation counts as set up (never a false "verified"). The price: if the other site stopped reading the link and the host then opens it in a browser, the "check" stays quiet for up to 12 h. The alternative (nagging for ever when an OTA never names itself) was judged worse.
* The panel's per-connection pill keeps its stricter rule (only a requester that names itself is "Protected"), so it can say "Partly protected" while the reminder is already quiet (R5, R7, PARTIAL). The reminder never nags where the panel says "Protected".
* "Only on Majestic" is refused (409 `LINK_IN_USE`) while a named site read the stay's Majestic link in the last 48 h, because the system then holds evidence against the statement.
* R5: a single failed check does not raise the banner.
* The inbox shows no banner.
* Support = the existing Support Center page (phone numbers there are not
  repeated here; see section 9).

## 7. Verification

See `D:\majestic-escape\evidence\calendar-reminder\` (server suite before/after,
new test file, mutation run, local browser run at 390 / 768 / 1440, dev and staging runs).

## 8. Rollout and rollback

Server first (additive: new route, new collection, extra fields), then the site.
Rollback: revert the site PR (the banner disappears; the endpoints are unused),
then the server PR. The new collection can stay or be dropped; nothing else reads it.

## 9. Known limits and follow-ups

* More than 50 stays: the reminder covers the newest 50 and `needsAction` counts only those (the calendar page picker has the same cap; a host with that many stays is a property manager who likely uses a channel manager).
* Cost: the overview's aggregate of imported rows has no date-bounded index (`checkOut`); it is narrowed by connection id and is the same kind of read the panel already does per stay. If hosts accumulate years of past imported rows, check it with `explain` on production data before adding an index through the migration script.
* Stays with `host: null` (e-mail only, legacy) are outside the host's own portfolio everywhere (`ownedListingsFilter` allows them for admins only) and so outside the reminder.
* An OTA that never requests the link stays at "check" after 24 h or "quiet" after 12 h; support can help.
* The admin Calendar sync page does not list stays without any connection (a follow-up if wanted).
* The Support Center page shows `+91 88306 27337` but its call button dials `+91 83699 95283`, and the host
  help center shows `88306 27338`. Pre-existing; worth fixing because the reminder sends hosts there.
