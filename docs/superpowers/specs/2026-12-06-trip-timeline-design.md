# Trip timeline, directions and host cancellation reasons (design)

Owner request, 2026-12-06: after a stay is confirmed the traveller should get the exact
location and be able to navigate there; every booking should show an Amazon-style live
status timeline (booked, confirmed, cancelled, refund started, refunded...), for successful
and cancelled bookings alike; and a host who has to cancel (for example the dates were
already booked elsewhere because the calendar was not updated) must be handled properly.
Owner gave a free hand ("do what's best and recommended").

## Goals

- Guest "View details" page (`/booking-summary`) shows a live timeline of the booking,
  read from the server, refreshed while something is still in progress.
- A confirmed, paid guest sees the stay's exact address and a "Get directions" button
  (Google Maps), on the details page and on the Trips list.
- A host cancelling a stay picks a reason; the guest sees it. The dates stay blocked on the
  host's calendar and only an admin can reopen them (Airbnb: "those nights will remain
  blocked and can't be manually unblocked", help article 3612), so a host cannot cancel to
  resell the dates. Airbnb forbids hosts asking guests to cancel (article 990), so "the guest
  asked" is not a reason.

## Non-goals

- No email changes (the Brevo templates are the owner's; a directions link in the
  confirmation email is a follow-up for the owner).
- No push notifications or websockets: polling is enough for a status page.
- No paid Google APIs: directions are a plain `google.com/maps/dir` link.
- No host-side timeline (hosts keep their current lists).

## Anti-goals

- Never reveal the exact address before a confirmed, paid booking (existing rule,
  `utils/bookingEntitlement.js`; unchanged).
- A timeline that claims money moved when it did not. Every refund step comes from the
  payment's recorded state (`services/refunds.js view`).
- Old clients (mobile app, cached site) keep working: every new request field is optional.

## Approaches considered

- **A (chosen): make the existing details page live.** It already loads `GET /booking/:id`;
  add the timeline, address and directions there. Least code, one place.
- B: a new trip page. Duplicates the details page.
- C: timeline inside the Trips list rows. Cramped on phones.

## Design

Server (server.me):
- `services/bookingTimeline.js`: pure `bookingTimeline(booking, payment, now)` returning
  `[{ key, state: "done" | "current" | "next" | "problem", at, ... }]` from fields that already
  exist (createdAt, notifications.paidAt / confirmedAt, requestExpiresAt, status, closedReason,
  closedAt, hostCancelReason, refundDecision, payment refundDue / refundedAt / refundId,
  checkIn / checkOut). Keys: requested, paid, host_reply, checking, confirmed, checkin,
  checkout, closed, no_refund, refund_delayed, refund_started, refund_completed, refund_settled.
- `utils/bookingView.js`: the guest's view of a guest booking gets `timeline`.
- Host cancel (`PATCH /booking/host/terminate` and the confirmed branch of
  `/booking/host/cancel`): optional `reason` in `HOST_CANCEL_REASONS`
  (dates_unavailable, property_issue, emergency, other; anything else, such as an older
  client's free text, is ignored, never refused), stored as `Booking.hostCancelReason`. Every host cancellation of a confirmed
  stay hands the stay's nights straight to a new host calendar block (`blockFor` = the cancelled
  booking; `services/bookingClosure.js keepNightsBlocked`, `inventory.transferNights`) instead of
  releasing them, so there is no moment the dates are bookable; `unblock-dates` refuses such a
  block (409 HOST_CANCEL_BLOCK) unless the caller is an admin. If the block cannot be created
  the nights are released as before (logged). Declines, admin and guest cancels block nothing.

Site (user.website):
- `components/booking/booking-timeline.tsx` renders the steps (labels live in the site).
- `/booking-summary`: timeline section; "{host} cancelled this booking" headline with the
  reason; "Where you're staying" card with the exact address, Get directions and Copy
  address for a confirmed paid stay with a real pin (no pin: directions by address text);
  refetch every 20 s while any step is current or a problem.
- Trips list: a Directions button on confirmed, paid, upcoming stays.
- Host bookings and active-bookings pages: the cancel confirmation becomes a dialog with a
  required reason that says the nights stay blocked.
- A host-cancelled guest gets "Find another stay for these dates" (Booking.com expects the
  property to help relocate the guest; we at least take them to the same search).

## Left to the builder

Exact copy, icons and layout within the site's existing components and brand green.
Treat a pin of exactly (15.2993, 74.124) (the add-listing default map centre) or 0 as no pin.
