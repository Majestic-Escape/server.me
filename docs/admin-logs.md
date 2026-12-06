# Admin logs and the platform email switch

Added 2026-12-06. Admin portal: **Logs** (API requests, Webhooks, Emails, Audit) and **Settings → Platform emails**.
Code: `services/opsLog.js` (write side), `services/adminLogs.js` (read side), `services/emailControl.js` (the switch),
`utils/sendEmail.js` `deliver()` (the one place that talks to Brevo), `middleware/requestLog.js`,
`services/webhookLog.js`, `controllers/adminOpsController.js` + `routes/adminOpsRoutes.js`.

## What is logged (and what never is)

Updated 2026-12-06: every record opens to every detail an admin needs (what was asked, where from, how, when, who, what
came back). Before that the logs kept only a thin summary on purpose; the rule is now "keep it all, except secrets".

| Log | One row per | Kept | Holds | Never holds |
|---|---|---|---|---|
| API requests (`apirequestlogs`) | recorded request | 7 days | method; the route **pattern** (`/api/v1/guests/ban/:id`) and the **path as asked** (ids kept, e-mails and tokens masked); the query string (secret parameters hidden); status, duration, sizes; who (kind + id; name, e-mail and role are looked up when the record is viewed); address (IPv6 cut to its /64), country (Cloudflare), Cloudflare ray; host called and which server answered; the whole user agent (300 chars); the headers that say how it arrived (language, content type, origin, the page it came from without its query string, forwarded protocol, app version); the JSON error `code` and `message`; for a failure the JSON answer, for a 5xx the error (name, message, top of the stack); the **body of a write** (JSON, bounded, secrets hidden); the request id (also sent back as `X-Request-Id`) | passwords, sign-in codes, tokens, cookies, `Authorization` and API-key headers, card numbers, CVV, bank account numbers, PAN / Aadhaar numbers, uploaded files, the answers of successful calls |
| Webhooks (`webhooklogs`) | Razorpay delivery | 90 days | event, event id, signature result, outcome, HTTP answer, ms, size, payment / order / payout id, amount, an allow-listed summary, how it arrived (address, country, user agent, allow-listed headers, request id) and the **whole payload** as Razorpay sent it with the payer's and the host's contact details **masked** (`as***@gmail.com`, `********3210`, the last four digits of a bank account). A delivery whose signature did not verify is never read as an event (its columns stay empty) but what it sent is kept, masked, or as a 500-character cleaned preview when it is not JSON | card numbers, CVV, expiry, full bank account numbers, the signature header, any secret |
| Emails (`emaillogs`) | mail attempt | 30 days | recipient, sender, kind, template id or subject, status, reason, Brevo message id, HTTP status and Brevo's own error code, error text (300 chars), attachment **count**, the **values filled into a template mail** (secrets hidden, 2000 chars), the **text of a server-built notification** (paragraphs kept, 2000 chars), the id and route of the API call that caused it | any sign-in code (those mails keep no values at all), a token in a link, an attachment's bytes |
| Audit (`adminauditlogs`) | admin action | for good | who, what, the target, the before/after of the change, and now where and how: address (IPv6 cut to its /64), country, user agent, method + route pattern, the request id. Scheduled tasks have no caller, so none of these | document contents, KYC document bytes |

Every string is stripped of control characters and bounded before it is stored, so a hostile user agent, subject or
error cannot forge or bloat a row. The viewer shows everything as plain text.

### How secrets are kept out (services/logCapture.js, unit tested in tests/batch-s/log-capture.test.js)

1. **By key**: a field whose name says it is a secret never keeps its value, at any depth: password, otp, a bare `code`,
   token, secret, authorization, cookie, api key, signature, cvv, card / account / PAN / Aadhaar / passport numbers, IFSC,
   UPI id, expiry, session, PIN. (`postalCode`, `countryCode`, `couponCode` are not secrets and stay.) The value becomes `[hidden]`.
2. **By value**: a JWT, a bearer token, a number that passes the card checksum, a long token-like string and a link whose
   query or path holds a token are replaced (`[token]`, `[card number]`, `token=[hidden]`), whatever the field is called.
   A `data:` URL becomes its type and size.
3. **By route**: sign-in, payment, KYC, bank, payout and webhook routes keep only a short allow-list of fields (email, names,
   phone, ids, amount, currency); everything else in the body is `[hidden]`.
4. **Bounded**: strings 300 characters, 20 list items, 40 keys, 5 levels, then the whole body 1500 characters; a bigger value
   becomes a note and a short preview. A key that could pollute a prototype or break a query is dropped or renamed.
5. Headers are an **allow-list**, never a block-list.
6. Webhook payloads: e-mail, phone and UPI id are masked; a card keeps only its last four digits, network and type.

Which API call caused a mail, an audit entry or a webhook is recorded through `services/requestContext.js` (an
AsyncLocalStorage set by `middleware/requestLog.js`), so every row of the same call shares the request id.

## Cost controls (the database is a free Atlas tier: 100 ops/s, 512 MB)

* **Expiry:** a TTL index on `at` per log collection (created on boot by `opsLog.ensureIndexes()`; a changed lifetime is
  applied in place with `collMod`). Lifetimes: `REQUEST_LOG_TTL_DAYS` (7), `EMAIL_LOG_TTL_DAYS` (30), `WEBHOOK_LOG_TTL_DAYS` (90).
* **API request log** (the only high-volume one), all per server process:
  * successful reads are sampled: `REQUEST_LOG_SAMPLE` (0.1 = 10%);
  * daily budget `REQUEST_LOG_DAILY_MAX` (4000), split 40% critical (5xx, slow >= `REQUEST_LOG_SLOW_MS` 1000), 40% normal
    (other 4xx, writes that worked), 20% low (404, 429, sampled reads): a flood of one kind cannot use up the room for another;
  * everything but a 5xx is rationed per client address: `REQUEST_LOG_PER_IP_PER_MINUTE` (10);
  * the rows of a day may not exceed `REQUEST_LOG_DAILY_BYTES` (5,000,000 per server): when the room runs short the heavy
    fields (body, answer, error, headers, query) go first, then the row itself;
  * rows wait in a buffer of at most 500 and are written with **one** `insertMany` per `REQUEST_LOG_FLUSH_MS` (5000) or
    100 rows: a request never waits for the database; a failed write is dropped, never retried;
  * `REQUEST_LOG=off` turns it off. OPTIONS preflights and `GET /` are never logged.
* **Email log:** rows for mail that was sent or failed are never capped (they are bounded by the provider's own limit);
  blocked and skipped rows share a daily budget `EMAIL_LOG_NOT_SENT_DAILY_MAX` (1500).
* **Webhook log:** verified deliveries are never capped (Razorpay sends few); forged ones share `WEBHOOK_LOG_REJECTED_DAILY_MAX` (100 per day per server), and what a forged delivery sent is kept to about 1 KB
  (anyone can post to that URL, so the worst case is 2 servers x 100 rows x about 1.5 KB x 90 days, roughly 27 MB).
* A budget of 0 records none of that kind. No Redis is used and no Digitap call is made by any of this.

Worst case with two servers: the request log is held to `REQUEST_LOG_DAILY_BYTES` per day (5 MB), so 7 days on two servers is at
most about 70 MB; mail and webhook rows are a few KB each and bounded by real mail and payment volume (tens of MB at the
extreme). Realistic use is a few MB. Write load: at most one `insertMany` per 5 s per server for requests, one `insertOne` per
mail and per webhook. The heavy part of a request row (path, query, body, headers, answer) is built only for a row that is
actually kept, so sampled-out traffic costs nothing extra.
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

`GET /api/v1/admin/logs/summary` (last 24 h), `/logs/requests`, `/logs/webhooks`, `/logs/emails`, `/logs/audit` (lists: what a
table row needs, without bodies, answers, payloads or mail contents) and the whole record of one row: `/logs/requests/:id`,
`/logs/webhooks/:id`, `/logs/emails/:id`, `/logs/audit/:id` (the record, the person behind it, the payment a webhook is about,
the API request a mail / audit entry / webhook belongs to, and what a request caused). A search text also finds a request id,
a path, a message, and (for requests and audit) a person by name or e-mail. Paging, sorting and the response block are the shared list contract (`utils/listQuery.js`). A filter value must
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
* A body is kept for writes only, never for a read; a body bigger than 1500 characters is replaced by a note and a preview.
* Rows written before 2026-12-06 lack the new fields (they expire by themselves after 7, 30 and 90 days).
* The API request that caused a mail or an audit entry is found by its id only if that request's own row was kept (sampling).
