// Booking upkeep that cannot wait for someone to click: expire unanswered
// requests, remind hosts, and settle refunds owed (retry, follow up, tell,
// remind ops). Run by the 15-minute calendar clock (GET /calendarSync/cron/sweep,
// cron-job.org) and the daily Vercel cron (GET /booking/cron/notify-sweep), so
// it needs no clock of its own. Each step is idempotent and bounded; one step
// failing never stops the others.
// shortcut: the steps' queries have no dedicated indexes (prod 2026-11-30: ~350 bookings,
// 30 payments; a scan every 15 min costs nothing). Add partial indexes on
// requestExpiresAt / requestRemindAt / refundDue.status when bookings pass ~50k.
const requestExpiry = require("./requestExpiry");
const refunds = require("./refunds");

async function run({ now = new Date(), budgetMs = 15_000 } = {}) {
  const stopAt = Date.now() + budgetMs;
  const left = () => Math.max(1_000, stopAt - Date.now());
  const out = {};
  const closure = require("./bookingClosure");
  for (const [name, step] of [
    ["expired", () => requestExpiry.expireDue({ now, budgetMs: left() })],
    ["reminded", () => requestExpiry.remindDue({ now, stopAt })],
    ["reconciled", () => closure.reconcile({ now, stopAt })],
    // before the refunds sweep: a resent closing mail already tells the refund
    ["closureMails", () => closure.retryClosureMails({ now, stopAt })],
    ["refunds", () => refunds.sweep({ now, budgetMs: left() })],
  ]) {
    try {
      out[name] = await step();
    } catch (err) {
      console.error(`[booking-maintenance] ${name} failed`, err.message);
      out[name] = { error: err.message };
    }
  }
  return out;
}

module.exports = { run };
