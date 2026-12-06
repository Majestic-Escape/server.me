# Admin logs and the platform email switch

Added 2026-12-06. Admin portal: **Logs** (API requests, Webhooks, Emails, Audit) and **Settings → Platform emails**.
Code: `services/opsLog.js` (write side), `services/adminLogs.js` (read side), `services/emailControl.js` (the switch),
`utils/sendEmail.js` `deliver()` (the one place that talks to Brevo), `middleware/requestLog.js`,
`services/webhookLog.js`, `controllers/adminOpsController.js` + `routes/adminOpsRoutes.js`.

## What is logged (and what never is)

| Log | One row per | Kept | Holds | Never holds |
|---|---|---|---|---|
| API requests (`apirequestlogs`) | recorded request | 7 days | method, route **pattern** (`/api/v1/guests/ban/:id`), status, ms, caller kind + id, IP (IPv6 cut to /64), internal flag, user agent (120 chars), the JSON error `code` | request or response bodies, query strings, headers, tokens, raw ids in URLs |
| Webhooks (`webhooklogs`) | Razorpay delivery | 90 days | event, event id, signature result, outcome, HTTP answer, ms, size, payment / order / payout id, amount, an **allow-listed** summary | the customer's email, phone, UPI id, card, notes; the host's bank account, IFSC or contact; the body of a delivery whose signature did not verify |
| Emails (`emaillogs`) | mail attempt | 30 days | recipient, kind, template id or subject, status, reason, Brevo message id, HTTP status, error text (300 chars), attachment **count** | the text, the params inside a mail, attachments, any sign-in code |
| Audit (`adminauditlogs`, existing) | admin action | for good | unchanged: ids and before/after of the change | unchanged (no emails, document bytes or full URLs) |

Every string is stripped of control characters and bounded before it is stored, so a hostile user agent, subject or
error cannot forge or bloat a row. The viewer shows everything as plain text. The route of a request that matched no route
(a bot probe, a mistyped URL) is its path with ids, emails, number-only segments, token-like segments and any segment
longer than 32 characters (a JWT, for instance) replaced by placeholders (`:id`, `:email`, `:n`, `:token`, `:long`).

## Cost controls (the database is a free Atlas tier: 100 ops/s, 512 MB)

* **Expiry:** a TTL index on `at` per log collection (created on boot by `opsLog.ensureIndexes()`; a changed lifetime is
  applied in place with `collMod`). Lifetimes: `REQUEST_LOG_TTL_DAYS` (7), `EMAIL_LOG_TTL_DAYS` (30), `WEBHOOK_LOG_TTL_DAYS` (90).
* **API request log** (the only high-volume one), all per server process:
  * successful reads are sampled: `REQUEST_LOG_SAMPLE` (0.1 = 10%);
  * daily budget `REQUEST_LOG_DAILY_MAX` (4000), split 40% critical (5xx, slow >= `REQUEST_LOG_SLOW_MS` 1000), 40% normal
    (other 4xx, writes that worked), 20% low (404, 429, sampled reads): a flood of one kind cannot use up the room for another;
  * everything but a 5xx is rationed per client address: `REQUEST_LOG_PER_IP_PER_MINUTE` (10);
  * rows wait in a buffer of at most 500 and are written with **one** `insertMany` per `REQUEST_LOG_FLUSH_MS` (5000) or
    100 rows: a request never waits for the database; a failed write is dropped, never retried;
  * `REQUEST_LOG=off` turns it off. OPTIONS preflights and `GET /` are never logged.
* **Email log:** rows for mail that was sent or failed are never capped (they are bounded by the provider's own limit);
  blocked and skipped rows share a daily budget `EMAIL_LOG_NOT_SENT_DAILY_MAX` (1500).
* **Webhook log:** verified deliveries are never capped (Razorpay sends few); forged ones share `WEBHOOK_LOG_REJECTED_DAILY_MAX` (300).
* A budget of 0 records none of that kind. No Redis is used and no Digitap call is made by any of this.

Worst case with two servers: about 56,000 request rows (7 days) + 90,000 email rows + 54,000 webhook rows, roughly 60 MB.
Realistic use is a few MB. Write load: at most one `insertMany` per 5 s per server for requests, one `insertOne` per mail and per webhook.
Measured (`npm run perf:related`, tests/perf/admin-logs.perf.js): the request log adds well under a millisecond per request; 600 requests
become a handful of write commands; every viewer answers in well under a second with the logs at the volumes above.

## The platform email switch

Admin → Settings → **Platform emails** (`GET/PATCH /api/v1/admin/email-control`, audited as `email.control.update`).

| State | Admin sign-in codes | Guest and host sign-in codes | Everything else (booking mail, alerts, notices, welcome, newsletter) |
|---|---|---|---|
| ON (default) | sent | sent | sent |
| OFF, "keep sign-in codes" ticked (default) | sent | sent | **blocked** |
| OFF, unticked | sent | **blocked**: 503 `EMAIL_PAUSED` | **blocked** |

* Blocked mail is **dropped, never queued**: switching back on releases nothing. It is logged as `blocked`.
* While emails are off the invoice and guest-list PDFs that the booking mails carry are **not built** (two headless-Chromium
  renders per paid booking saved; `services/bookingNotifications.js` buildAttachments).
* Admin sign-in codes are never blocked, so an admin can always sign in to switch emails back on.
* Sign-in endpoints (`/login/request-otp`, `/register/request-otp`) check the switch **before** saving a code, creating an
  account or counting the person's hourly allowance (`signInRefusal()` in `utils/sendEmail.js`); `deliver()` is the safety net
  for any other caller (it throws `EmailPausedError`).
* A reserved test address (`.test`, `.invalid`, ...) or a staging allow-list miss is skipped exactly as before: the switch
  never turns a dev/staging sign-in into an error.
* The switch is read through a per-instance cache (`EMAIL_CONTROL_CACHE_MS`, 15 s): the server that saved sees it at once,
  the other within 15 s. A read error keeps the last known value, or "on" if there is none (fail open: a database blip
  must never stop a sign-in code).
* `EMAIL_DISABLED=1` (tests only) still records mail but now also obeys the switch.

## Endpoints (all admin only, `no-store`)

`GET /api/v1/admin/logs/summary` (last 24 h), `/logs/requests`, `/logs/webhooks`, `/logs/webhooks/:id`, `/logs/emails`,
`/logs/audit`. Paging, sorting and the response block are the shared list contract (`utils/listQuery.js`). A filter value must
be one plain string from a closed set, a number or a date: `?status[$ne]=1`, `?q=a&q=b` or a bad date is a 400
`INVALID_FILTER`. A search text is escaped into a literal. A page size of 0, a negative one or text is a page of 20: the shared
contract's `?limit=0` ("every row") is deliberately not honoured here, because the audit trail never expires.

## Operating it

* Indexes: created on boot; `node scripts/ensure-indexes.js` also covers them.
* Change a lifetime: set the env var and restart; the TTL index is updated in place.
* Pause request logging: `REQUEST_LOG=off` and restart.
* Roll back: revert the PR. The log collections stay behind and expire by themselves; nothing else depends on them.
  The email switch document (`sitesettings` `_id: "email_control"`) is only read by this code.
* Removed with this change: `jobs/sendEmails.js`, `pendingKYCMailer.js` and `utils/sendPendingKycMail.js` (unused mail
  scripts that bypassed the switch; two of them held real addresses).
* The webhook handler answers exactly as before. It now returns an outcome string from `processWebhookEvent` and the payout
  handlers, and no longer prints the full webhook body to the console outside dev (it carries customer and bank details).

## Known limits

* The request log is sampled by design: counts in the viewer are of recorded rows, not of all traffic. A restart loses up to
  5 seconds of buffered request rows.
* The switch fails open (see above), including in the few seconds before the database connection is up after a restart.
* The per-IP cap and the daily budgets are per server process and reset on restart.
* Viewing the logs is not itself audited.
