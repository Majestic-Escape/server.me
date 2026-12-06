# Trip timeline, directions and host cancel reasons: plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use `- [ ]`.

**Goal:** live booking timeline + exact-address directions for guests; host cancel reasons with dates kept blocked.
**Spec:** `docs/superpowers/specs/2026-12-06-trip-timeline-design.md`
**Repos / worktrees:** server `D:\majestic-escape\server.me-trip`, site `D:\majestic-escape\user.website-trip`, both on `feat/trip-timeline` from `origin/development`.

**Ruling (2026-12-06, after OTA research):** the block is always made on a host cancellation (no opt-out flag) and only an admin can reopen it, as on Airbnb (help 3612); no "guest asked" reason (Airbnb help 990). Cost if wrong: a host who cancelled by mistake needs support to reopen the dates.

## Global constraints
- Every new request field optional; unknown `reason` is ignored (old clients send free text).
- Exact address only for a confirmed, paid guest booking (unchanged rule).
- No new dependencies. Brand green, existing components. No em dashes in copy.

## Review focus
1. A booking without a populated payment (legacy rows, `payment` an id): timeline still renders, no refund steps invented.
2. The host-cancel block when an iCal import already holds or overlaps the nights: no duplicate-key crash; cancel still succeeds.
3. Host cancel of a pending request (decline) must not create a block.
4. Owed refund (gateway refused): timeline shows a problem step, never "refunded".
5. Pin missing / default centre: directions fall back to address text, never a wrong pin.

### Task 1: `services/bookingTimeline.js` (server)
- [ ] Test `tests/batch-s/booking-timeline.test.js` (pure, no DB): instant confirmed future stay → paid done, confirmed done, checkin next, checkout next; request pending → requested done, host_reply current (at = requestExpiresAt); guest cancelled with processed refund → closed done (by "guest"), refund_completed done with amount + refundId; owed → refund_delayed problem; pending → refund_started done + refund_completed current; refundDecision none → no_refund done; host_cancelled carries hostCancelReason; needsAttention → checking current; past stay → checkin/checkout done.
- [ ] Run, see fail; implement; run, see pass.

### Task 2: view + host cancel reason + kept block (server)
- [ ] Tests in `tests/batch-s/host-cancel-reason.test.js` (API, harness `setup.js`): GET /booking/:id as guest has `timeline`; host terminate with `{ reason: "dates_unavailable" }` → booking cancelled + `hostCancelReason`, full refund, nights now held by a new `action: "host"` block covering the same dates, a guest booking for those dates gets 409; only an admin can unblock them; `reason: "nope"` → 400 and booking untouched; host decline of a pending request → no block.
- [ ] `models/Booking.js` `hostCancelReason`, `blockFor` (block → cancelled booking id).
- [ ] `inventory.transferNights(fromId, toId, kind)`; `closeBooking({ ..., extra, blockForHost })`.
- [ ] Controller: validate + pass through; `bookingView` adds `timeline` for the guest.
- [ ] Full suite `npm test` green.

### Task 3: site guest side
- [ ] `src/components/booking/booking-timeline.tsx` + `src/lib/booking-location.ts` (address line, has-real-pin, directions URL) with a small self-check test if the repo has a unit runner, else asserts in a node script.
- [ ] `/booking-summary`: timeline, host-cancel headline + reason, location card, refetchInterval.
- [ ] Trips list Directions button.
- [ ] `npx tsc --noEmit` (or repo typecheck) + `npm run lint` + `npm run build` green.

### Task 4: site host cancel dialog
- [ ] `src/components/host/host-cancel-dialog.jsx`; both host pages use it for "cancel"; `hostBookingAction(kind, booking, extra)` sends `reason`.
- [ ] Build green.

### Task 5: ship
- [ ] PRs into `development` (both repos), merge, dev deploy check; promote to `staging`; staging E2E: guest view of a confirmed stay (address + directions), host cancel with reason + block (owner pays the test booking), timeline states, Trips button; then message other Majestic sessions and promote to `production`; prod smoke (read-only).
