# Admin sessions: renewing the 7-day token

The admin token (`/admin/verify-otp`, `/admin/login`) is a JWT that lives 7 days. Without renewal an admin who uses the portal every day was signed out every week and had to ask for a new emailed code, which also spends the mail quota.

`POST /api/v1/admin/refresh-token` (admin token only) swaps a token that is at least a day old for a fresh 7-day one. The admin portal calls it by itself (`components/session-keep-alive.tsx` in admin.site) at most once a day, only while the dashboard is open.

## Rules

* Only a valid admin token gets an answer: no token, forged, expired, banned or deleted admin, a guest or host token (403), or a role-admin user whose sessions were revoked (`tokenVersion`) all fail like any admin route. The caller is re-checked on every renewal, so a banned admin cannot keep renewing.
* A token younger than a day is answered `200 {refreshed:false, expiresAt}` and nothing is minted. This also covers `ADMIN_SESSION_MAX_DAYS=0` (renewing switched off).
* A renewed token carries the same claims as the old one plus `sessionStart`, the time of the original sign-in. Nothing else changes, so it works exactly like the first token.
* A session can never be extended past `ADMIN_SESSION_MAX_DAYS` (default 30) from `sessionStart`: the last token is shortened to end exactly there, and after that the answer is `401 SESSION_MAX_AGE`. A `sessionStart` that is in the future or after the token's own issue time is ignored.
* The old token stays valid until it expires on its own (nothing is revoked or stored), the answer is `Cache-Control: no-store`, and a renewal writes nothing to the database.

## Operations

* Change the cap: set `ADMIN_SESSION_MAX_DAYS` and restart. `0` switches renewing off (admins sign in every 7 days again).
* Revoking access is unchanged: ban the admin, or for role-admin users bump `tokenVersion`. Renewal does not outlive either.
* Roll back: revert the PR. Tokens already issued stay valid until they expire (at most 7 days, 30 days from the original sign-in at the very latest).

Tests: `tests/batch-s/admin-refresh-token.test.js` (server), `npm run check:session` and the browser test `admin-session.js` (admin).
