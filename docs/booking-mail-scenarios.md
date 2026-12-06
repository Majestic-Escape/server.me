# Booking emails: who gets what, and what can stop one

Checked 2026-12-06 against the code, the automated tests (`booking-mail-flows`, `booking-views-mail`, `email-control`,
`email-log`, `late-capture`, `refunds`, `mail-reserved-domains`: 79 tests) and real runs on staging (every mail below
was logged `sent`, none `failed`). The sender is `utils/sendEmail.js`; the booking flows are in
`services/bookingNotifications.js`. Logical template numbers map to the Brevo ids of the "(v2)" set through
`TEMPLATE_V2` (13 is Brevo 57, and so on). All of them were confirmed present and active in the production Brevo
account on 2026-12-06.

| Scenario | Guest | Host | Admins |
|---|---|---|---|
| Instant stay paid | 35 (invoice PDF) | 34 (guest list PDF) | 36 |
| Request paid, waiting for the host | 42 | 8, plus a reminder before the deadline | 9 |
| Host accepts | 10 (invoice PDF) | 19 (guest list PDF) | 18 |
| Host declines | 11 | 17 | 16 |
| Guest withdraws a request, or cancels a stay | 22 | 20 | 21 |
| Host cancels a confirmed stay | 13 | 14 | 15 |
| Admin cancels | 32 | 33 | 31 |
| Request expires | plain notice | plain notice | plain note |
| Payment arrives after the hold expired (late capture) | plain notice | none | plain note |
| Refund owed, then sent or returned | plain notices (`refunds.tellGuest`) | none | alert on the first failure, then a daily reminder |
| Stay ended | 12 (review request) | 43 (review request) | none |

No mail by design: an unpaid hold cancelled or expired, a host blocking or unblocking dates, an imported OTA booking.

## What decides whether a mail goes out

1. A reserved test address (`.test`, `.invalid`, ...) is skipped (staging); a staging allow-list miss is skipped.
2. The admin "Platform emails" switch (`services/emailControl.js`). While it is off, ordinary mail is DROPPED: logged as
   `blocked`, never queued, never retried (so switching back on cannot release old mail). Today: never saved, so on.
3. Brevo answers an error or times out (15 s): the one mail fails, the others of the same event still go, and the
   event is retried. Recipients already sent are remembered in `Booking.notifications.sent`, so a retry never
   duplicates them.

Retry cadence: closing mails (cancellations) and refund notices every 15 minutes (`bookingMaintenance`, 3-day window);
confirmation / paid mails by the daily 05:30 UTC `notify-sweep` (3-day window, only while the stay has not ended).

## Known gaps (flagged, not changed)

- A confirmation that failed (Brevo down, or PDF generation failed) waits for the daily sweep, not 15 minutes.
  `buildAttachments` has no fallback: if the invoice PDF cannot be rendered the whole confirmation fails instead of
  going out without the attachment. A daily PDF render probe on both servers would catch a broken Chromium early.
- Switch off = dropped for good (design, see above).
- A payment held for review (`needsAttention`) sends the guest nothing until an admin resolves it; the site page explains.
- The late-capture guest notice and the admin alert mails (refund failed, over limit) are logged on failure but not retried.
- The review-request mails (12, 43) are not retried.
- No pre-arrival mail exists (check-in details, address, directions). Airbnb sends these 48 hours before arrival.
- The host-cancel guest mail (13) does not carry the host's reason (shown on the booking page instead); passing it
  needs a template edit in Brevo.

## How to check one

Admin, Logs, Emails (or the `emaillogs` collection: status `sent`, `failed`, `blocked`, `skipped`, plus the Brevo
message id). Staging replaces the Brevo call with a test seam (`provider: "test"`), so it proves our side only; the
live path was last confirmed by a sign-in code accepted by Brevo (HTTP 201) from the ARM servers and platform mails
reaching the owner's inbox.
