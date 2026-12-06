# Booking timeline, directions and host cancellations

Owner request 2026-12-06. Design and plan: `docs/superpowers/specs/2026-12-06-trip-timeline-design.md`,
`docs/superpowers/plans/2026-12-06-trip-timeline.md`.

## What a guest sees

`GET /booking/:id` and the guest's booking list carry `timeline` for the guest's OWN bookings (hosts and admins
get the shape they always had). Built by `services/bookingTimeline.js` from fields the booking and its payment
already record, so it never shows a step that did not happen:

| step key | meaning |
|---|---|
| `paid` / `requested` | booked and paid / request sent and paid |
| `host_reply` | waiting for the host (at = the request deadline) |
| `checking` | money taken, Majestic is checking the dates (`needsAttention`) |
| `confirmed`, `checkin`, `checkout` | the stay |
| `closed` | cancelled / declined / expired; `by` = guest, host, majestic, system; `hostReason` for a host cancel |
| `refund_started`, `refund_completed`, `refund_delayed`, `refund_settled`, `no_refund` | the money, from `Payment.refundDue` |

Each step: `{ key, state: done|current|next|problem, at, ... }`. The site (`/booking-summary`) polls every 20 s
while a step is current/problem or the booking is open with steps to come, and stops when it is final.
The "refund completed" step flips when the server polls Razorpay for a pending refund (about every 30 minutes;
there is no refund webhook). Subscribing Razorpay's `refund.processed` event and calling `refunds.poll` from the
webhook handler would make it instant.

The exact address and pin already reach only the guest of a confirmed, paid booking
(`utils/bookingEntitlement.js`); the site shows them with a Google Maps directions link (no API key).

## Host cancels a confirmed stay (Airbnb's rules)

`PATCH /booking/host/terminate` (and the confirmed branch of `/host/cancel`):

- optional `reason`: `dates_unavailable`, `property_issue`, `emergency`, `other`. Anything else (an older client's
  free text) is ignored, never refused. Stored as `Booking.hostCancelReason`, shown to the guest. There is
  deliberately no "the guest asked" reason: Airbnb forbids hosts asking guests to cancel (help 990).
- the guest gets a full refund (unchanged);
- the stay's nights are handed IN PLACE to a new host block (`Booking.blockFor` = the cancelled booking), so the
  dates are never bookable in between and stay "Not available" on the OTA export feed. Airbnb: those nights stay
  blocked and the host cannot unblock them (help 3612). `POST /booking/unblock-dates` answers 409
  `HOST_CANCEL_BLOCK` for a host; an admin can still reopen them (a live OTA booking on the same nights takes the
  first night over: A9). Splitting a block keeps `blockFor` on the tail.
- crash safety: `blockNights` is written with the close; if the process stops before the block exists or before the
  nights moved, `bookingClosure.reconcile()` finishes it into the SAME block (never a second one) and the nights stay
  held by the cancelled booking meanwhile.
- declines (`host_declined`), admin cancels, guest cancels and expiries free the nights as before.

## Calendars (what the tests pin: `tests/batch-s/host-cancel-calendar.test.js`)

- guest cancel: free for search, check-dates and checkout; gone from the OTA feed;
- host cancel: "Not available" to OTAs throughout; shown as blocked on the host's calendar read; the host cannot reopen;
- an OTA booking overlapping a paid stay (calendar not updated), then the host cancels: the block keeps the nights,
  the recorded clash clears at the daily FULL sync pass (as after any cancellation), an admin reopen hands the first
  night to the live OTA booking, the rest stays closed;
- an OTA booking arriving after a host cancel shares the block (not a clash).

## Known limits

- The mobile app's host "Terminate booking" sends no reason and does not tell the host the nights stay blocked.
- The host calendar page still offers an "Unblock" confirm for such a night and then shows the server's message.
  Polish idea: a host-only `locked` list from `blocked-dates` plus a plain explanation (touches the calendar page).
- Rollback: revert the feature PRs (server #227 and #231; site #360, #362). Existing blocks stay valid host blocks.
