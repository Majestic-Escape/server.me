// What a host should do about ONE connection, in plain words
// (docs/host-calendar-reminder.md section 4.2).
//
// Pure: no database, no clock of its own. The host panel (connections.serialize)
// and the account-wide reminder (reminder.js) both call it, so the two can
// never disagree about the same connection.
//
// The two directions are judged separately and the more urgent one wins (ties
// go to the inbound side): a stale calendar must not hide an unfinished
// Majestic link, nor the other way round. Levels, quiet to urgent:
//   ok      nothing to do (verified: true only when both directions are proven)
//   wait    in progress, nothing to do but wait
//   check   the host should look
//   finish  one step is missing (the Majestic link is not in the other site)
//   fix     something is broken or two bookings overlap
const LEVELS = ["ok", "wait", "check", "finish", "fix"];
const WAIT_LONG_MS = 24 * 3600_000; // a host who said "added" gets a day before we ask them to check
const rank = (level) => LEVELS.indexOf(level);

const PAUSED_TEXT = "Majestic has paused calendar checks for a short time. There is nothing for you to do.";

function item(level, code, message, verified = false) {
  return { level, code, message, verified };
}
function time(value) {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
}

// Other site -> Majestic. Overlaps first: a stale label must never hide a double booking.
function inboundSide({ label, inbound, counts, paused, conn, now }) {
  if ((counts.conflicts || 0) > 0 || (counts.overlaps || 0) > 0) {
    return item("fix", "OVERLAP", `A booking on ${label} overlaps another booking. Check both sites, as one guest may need to be moved.`);
  }
  const reason = (inbound && inbound.reason) || null;
  switch (inbound && inbound.state) {
    case "HEALTHY":
      return item("ok", "WORKING", `Majestic is reading your ${label} calendar.`, true);
    case "PARTIAL":
      return item("ok", "PARTIAL", reason || `Some entries in your ${label} calendar could only be partly read.`);
    case "DEGRADED": // one failed check: transient, the panel shows it, the banner stays quiet
      return item("ok", "RETRYING", `The last check of ${label} didn't work. We'll try again automatically.`);
    case "PENDING": {
      // a first read that never happens is for the host to nudge, not to wait for ever
      const since = time(conn.sync && conn.sync.firstAttemptAt) ?? time(conn.createdAt);
      if (since !== null && now.getTime() - since >= WAIT_LONG_MS) return item("check", "FIRST_CHECK_LONG", `We still haven't been able to read your ${label} calendar. Open calendar sync and press Check ${label} now.`);
      return item("wait", "FIRST_CHECK", `We're reading your ${label} calendar for the first time.`);
    }
    case "STALE":
      return paused ? item("wait", "PAUSED", PAUSED_TEXT) : item("check", "STALE", `${label} hasn't been checked for a while, so its newest bookings may be missing here.`);
    case "BROKEN":
      return item("fix", "BROKEN", reason || `We can't read your ${label} calendar. Check its link.`);
    case "NEEDS_ATTENTION":
      return item("fix", "NEEDS_ATTENTION", reason || `Something in your ${label} calendar needs a look.`);
    default:
      return item("check", "UNKNOWN", `We couldn't tell if your ${label} calendar is working. Open calendar sync to check.`);
  }
}

// Majestic -> other site. Majestic can only see that SOMEONE requested the link.
function outboundSide({ label, outbound, exp, now }) {
  switch (outbound && outbound.state) {
    case "ACTIVE":
      return item("ok", "WORKING", `${label} is picking up your Majestic link.`, true);
    case "NOT_CONFIRMED":
    case "NOT_SET_UP":
      return item("finish", "NOT_CONFIRMED", `Add your Majestic link in ${label}, so it stops selling nights that are booked here.`);
    case "WAITING": {
      const said = time(exp.hostConfirmedAt);
      if (said !== null && now.getTime() - said < WAIT_LONG_MS) return item("wait", "WAITING", `Waiting for ${label} to pick up your Majestic link. This usually takes a few hours.`);
      return item("check", "WAITING_LONG", `${label} still hasn't picked up your Majestic link. Check it is saved there.`);
    }
    case "OPENED": {
      // No OTA documents its fetcher's name, so one that never names itself would
      // stay "opened" for ever. After the host said "added", a request that came
      // later counts as set up (never as verified). A one-off test in a browser
      // does not keep this alive: 12 h without a request turns it into QUIET.
      const said = time(exp.hostConfirmedAt);
      const served = time(exp.lastServedAt);
      if (said !== null && served !== null && served >= said) return item("ok", "UNVERIFIED", `Your Majestic link is being read, but we can't tell if it is ${label}, so we can't be fully sure.`);
      return item("check", "OPENED", `Something opened your Majestic link, but we can't tell it was ${label}. Check it is saved there.`);
    }
    case "QUIET":
      return item("check", "QUIET", `${label} hasn't picked up your Majestic link lately. Check it is still saved there.`);
    default:
      return item("check", "UNKNOWN", `We couldn't tell if ${label} picks up your Majestic link. Open calendar sync to check.`);
  }
}

// inbound / outbound: { state, reason? } exactly as connections.states() returns them.
function attentionOf({ label, inbound, outbound, counts = {}, conn = {}, paused = false, now = new Date() }) {
  const exp = (conn && conn.export) || {};
  const a = inboundSide({ label, inbound, counts, paused, conn, now });
  const b = outboundSide({ label, outbound, exp, now });
  const worst = rank(b.level) > rank(a.level) ? b : a;
  if (worst.level !== "ok") return { ...worst, verified: false };
  if (a.verified && b.verified) return item("ok", "WORKING", `Working both ways with ${label}.`, true);
  return { ...(a.verified ? b : a), verified: false };
}

const STATE_OF = { ok: "PROTECTED", wait: "WAIT", check: "CHECK", finish: "FINISH", fix: "FIX" };

// levels: the attention levels of a stay's active connections. An
// acknowledgement ("only on Majestic") only counts while nothing is connected.
function listingState(levels, onlyHere) {
  if (!levels.length) return onlyHere ? "ONLY_HERE" : "SETUP";
  const worst = levels.reduce((w, l) => (rank(l) > rank(w) ? l : w), "ok");
  return STATE_OF[worst];
}

module.exports = { LEVELS, WAIT_LONG_MS, attentionOf, listingState };
