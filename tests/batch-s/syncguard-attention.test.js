// Host reminder rules (docs/host-calendar-reminder.md section 4.2): pure, no database.
// One row per rule; the boundaries (24 h, "after the confirmation") are exact.
const { test } = require("node:test");
const assert = require("node:assert");
const { attentionOf, listingState, LEVELS, WAIT_LONG_MS } = require("../../services/calendarSync/attention");

const NOW = new Date("2026-12-06T12:00:00.000Z");
const HOUR = 3_600_000;
const ago = (ms) => new Date(NOW.getTime() - ms);
const LABEL = "Airbnb";

function judge({ inbound = { state: "HEALTHY" }, outbound = { state: "ACTIVE" }, counts = {}, exp = {}, paused = false } = {}) {
  return attentionOf({ label: LABEL, inbound, outbound, counts, conn: { export: exp }, paused, now: NOW });
}
const pick = (a) => `${a.level}/${a.code}`;

test("levels run from quiet to urgent and a soft wait lasts 24 hours", () => {
  assert.deepStrictEqual(LEVELS, ["ok", "wait", "check", "finish", "fix"]);
  assert.strictEqual(WAIT_LONG_MS, 24 * HOUR);
});

test("R10: both directions verified is ok and verified", () => {
  const a = judge();
  assert.deepStrictEqual({ level: a.level, code: a.code, verified: a.verified }, { level: "ok", code: "WORKING", verified: true });
});

test("R1: an overlap outranks everything, even a stale calendar", () => {
  assert.strictEqual(pick(judge({ inbound: { state: "STALE", reason: "old" }, counts: { conflicts: 1 } })), "fix/OVERLAP");
  assert.strictEqual(pick(judge({ inbound: { state: "STALE" }, counts: { overlaps: 2 } })), "fix/OVERLAP");
  assert.strictEqual(pick(judge({ inbound: { state: "HEALTHY" }, outbound: { state: "NOT_CONFIRMED" }, counts: { conflicts: 1 } })), "fix/OVERLAP");
  assert.match(judge({ counts: { conflicts: 1 } }).message, /Airbnb/);
});

test("R2: a broken or needs-attention calendar is fix and keeps the server's own reason", () => {
  const reason = "The calendar link no longer works (not found).";
  for (const state of ["BROKEN", "NEEDS_ATTENTION"]) {
    const a = judge({ inbound: { state, reason } });
    assert.strictEqual(pick(a), `fix/${state}`);
    assert.strictEqual(a.message, reason);
    assert.strictEqual(a.verified, false);
  }
  assert.match(judge({ inbound: { state: "BROKEN" } }).message, /Airbnb/);
  assert.match(judge({ inbound: { state: "NEEDS_ATTENTION" } }).message, /Airbnb/);
});

test("R3: stale is check; while Majestic's own sync is paused it is wait and blames nobody; real problems are not hidden by the pause", () => {
  assert.strictEqual(pick(judge({ inbound: { state: "STALE" } })), "check/STALE");
  const paused = judge({ inbound: { state: "STALE" }, paused: true });
  assert.strictEqual(pick(paused), "wait/PAUSED");
  assert.match(paused.message, /paused/i);
  assert.strictEqual(pick(judge({ inbound: { state: "BROKEN", reason: "x" }, paused: true })), "fix/BROKEN");
  assert.strictEqual(pick(judge({ counts: { overlaps: 1 }, paused: true })), "fix/OVERLAP");
});

test("R4: the first read of a new calendar is a soft wait", () => {
  const a = judge({ inbound: { state: "PENDING" } });
  assert.strictEqual(pick(a), "wait/FIRST_CHECK");
  assert.match(a.message, /Airbnb/);
});

test("R5: one failed check shows nothing and is not verified, but never hides an unfinished setup", () => {
  const a = judge({ inbound: { state: "DEGRADED", reason: "timeout" } });
  assert.deepStrictEqual({ level: a.level, code: a.code, verified: a.verified }, { level: "ok", code: "RETRYING", verified: false });
  assert.strictEqual(pick(judge({ inbound: { state: "DEGRADED" }, outbound: { state: "NOT_CONFIRMED" } })), "finish/NOT_CONFIRMED");
});

test("R6: the Majestic link not added in the other site is finish", () => {
  for (const state of ["NOT_CONFIRMED", "NOT_SET_UP"]) {
    const a = judge({ outbound: { state } });
    assert.strictEqual(pick(a), "finish/NOT_CONFIRMED");
    assert.match(a.message, /Airbnb/);
    assert.match(a.message, /Majestic link/);
  }
});

test("R8/R9: waiting for the first request is soft for 24 hours, then check", () => {
  const waiting = { state: "WAITING" };
  assert.strictEqual(pick(judge({ outbound: waiting, exp: { hostConfirmedAt: ago(24 * HOUR - 60_000) } })), "wait/WAITING");
  assert.strictEqual(pick(judge({ outbound: waiting, exp: { hostConfirmedAt: ago(24 * HOUR) } })), "check/WAITING_LONG");
  assert.strictEqual(pick(judge({ outbound: waiting, exp: { hostConfirmedAt: ago(48 * HOUR) } })), "check/WAITING_LONG");
  // an age that cannot be judged is never treated as soft
  assert.strictEqual(pick(judge({ outbound: waiting, exp: {} })), "check/WAITING_LONG");
  assert.strictEqual(pick(judge({ outbound: waiting, exp: { hostConfirmedAt: "not a date" } })), "check/WAITING_LONG");
});

test("R7: an unnamed requester after the host confirmed counts as set up, never as verified", () => {
  const opened = { state: "OPENED" };
  const a = judge({ outbound: opened, exp: { hostConfirmedAt: ago(5 * HOUR), lastServedAt: ago(HOUR) } });
  assert.deepStrictEqual({ level: a.level, code: a.code, verified: a.verified }, { level: "ok", code: "UNVERIFIED", verified: false });
  assert.match(a.message, /Airbnb/);
  // a request at the very moment of the confirmation counts as after it
  assert.strictEqual(pick(judge({ outbound: opened, exp: { hostConfirmedAt: ago(HOUR), lastServedAt: ago(HOUR) } })), "ok/UNVERIFIED");
});

test("R9: opened before the host confirmed, or never confirmed, or without a time, is check", () => {
  const opened = { state: "OPENED" };
  assert.strictEqual(pick(judge({ outbound: opened, exp: { hostConfirmedAt: ago(HOUR), lastServedAt: ago(2 * HOUR) } })), "check/OPENED");
  assert.strictEqual(pick(judge({ outbound: opened, exp: { lastServedAt: ago(HOUR) } })), "check/OPENED");
  assert.strictEqual(pick(judge({ outbound: opened, exp: { hostConfirmedAt: ago(HOUR) } })), "check/OPENED");
});

test("R9: a link nobody requested for 12 hours is check", () => {
  const a = judge({ outbound: { state: "QUIET" }, exp: { hostConfirmedAt: ago(30 * HOUR), lastServedAt: ago(13 * HOUR) } });
  assert.strictEqual(pick(a), "check/QUIET");
  assert.match(a.message, /Airbnb/);
});

test("PARTIAL is set up but not verified and keeps the server's reason", () => {
  const reason = "This calendar was read, but some entries have dates Majestic can't read.";
  const a = judge({ inbound: { state: "PARTIAL", reason } });
  assert.deepStrictEqual({ level: a.level, code: a.code, verified: a.verified, message: a.message }, { level: "ok", code: "PARTIAL", verified: false, message: reason });
});

test("the more urgent side wins and a tie goes to the inbound side", () => {
  assert.strictEqual(pick(judge({ inbound: { state: "STALE" }, outbound: { state: "QUIET" } })), "check/STALE");
  assert.strictEqual(pick(judge({ inbound: { state: "PENDING" }, outbound: { state: "NOT_CONFIRMED" } })), "finish/NOT_CONFIRMED");
  assert.strictEqual(pick(judge({ inbound: { state: "STALE" }, outbound: { state: "NOT_CONFIRMED" } })), "finish/NOT_CONFIRMED");
  assert.strictEqual(pick(judge({ inbound: { state: "BROKEN", reason: "x" }, outbound: { state: "NOT_CONFIRMED" } })), "fix/BROKEN");
  assert.strictEqual(pick(judge({ inbound: { state: "PENDING" }, outbound: { state: "WAITING" }, exp: { hostConfirmedAt: ago(HOUR) } })), "wait/FIRST_CHECK");
});

test("a state nobody planned for is never silently fine", () => {
  assert.strictEqual(pick(judge({ inbound: { state: "SOMETHING_NEW" } })), "check/UNKNOWN");
  assert.strictEqual(pick(judge({ outbound: { state: "SOMETHING_NEW" } })), "check/UNKNOWN");
  // nothing at all (a connection the states code could not judge) is not fine either
  assert.strictEqual(pick(judge({ inbound: null, outbound: null })), "check/UNKNOWN");
});

test("every message names the site (or the pause), is short and has no em dash", () => {
  const inbounds = ["HEALTHY", "PARTIAL", "DEGRADED", "STALE", "BROKEN", "NEEDS_ATTENTION", "PENDING"];
  const outbounds = ["ACTIVE", "OPENED", "QUIET", "WAITING", "NOT_CONFIRMED", "NOT_SET_UP"];
  const exps = [{}, { hostConfirmedAt: ago(HOUR), lastServedAt: ago(30 * 60_000) }, { hostConfirmedAt: ago(30 * HOUR) }];
  let n = 0;
  for (const i of inbounds) for (const o of outbounds) for (const paused of [false, true]) for (const counts of [{}, { conflicts: 1 }]) for (const exp of exps) {
    const a = judge({ inbound: { state: i }, outbound: { state: o }, paused, counts, exp });
    n++;
    assert.ok(LEVELS.includes(a.level), `${i}/${o}: level ${a.level}`);
    assert.ok(typeof a.message === "string" && a.message.length > 0 && a.message.length <= 200, `${i}/${o}: message`);
    assert.ok(!a.message.includes("—"), `${i}/${o}: em dash in "${a.message}"`);
    assert.ok(a.code !== "PAUSED" ? a.message.includes(LABEL) : /paused/i.test(a.message), `${i}/${o}: "${a.message}"`);
    assert.strictEqual(typeof a.verified, "boolean");
    if (a.verified) assert.strictEqual(a.level, "ok");
  }
  assert.strictEqual(n, 7 * 6 * 2 * 2 * 3);
});

test("a stay is folded from its connections; an acknowledgement only counts while nothing is connected", () => {
  assert.strictEqual(listingState([], false), "SETUP");
  assert.strictEqual(listingState([], true), "ONLY_HERE");
  assert.strictEqual(listingState(["ok"], false), "PROTECTED");
  assert.strictEqual(listingState(["ok", "ok"], true), "PROTECTED");
  assert.strictEqual(listingState(["ok", "wait"], false), "WAIT");
  assert.strictEqual(listingState(["wait", "check"], false), "CHECK");
  assert.strictEqual(listingState(["check", "finish", "wait"], false), "FINISH");
  assert.strictEqual(listingState(["ok", "fix", "finish"], true), "FIX");
});

test("R4: a first read that never happens is a soft wait for 24 hours, then check", () => {
  const pending = { state: "PENDING" };
  const at = (ms) => attentionOf({ label: LABEL, inbound: pending, outbound: { state: "ACTIVE" }, conn: { export: {}, sync: { firstAttemptAt: ago(ms) } }, now: NOW });
  assert.strictEqual(pick(at(24 * HOUR - 60_000)), "wait/FIRST_CHECK");
  assert.strictEqual(pick(at(24 * HOUR)), "check/FIRST_CHECK_LONG");
  assert.match(at(25 * HOUR).message, /Airbnb/);
  assert.match(at(25 * HOUR).message, /Check Airbnb now/);
  // no timestamp at all stays soft; createdAt is the fallback
  assert.strictEqual(pick(judge({ inbound: pending })), "wait/FIRST_CHECK");
  assert.strictEqual(pick(attentionOf({ label: LABEL, inbound: pending, outbound: { state: "ACTIVE" }, conn: { export: {}, createdAt: ago(30 * HOUR) }, now: NOW })), "check/FIRST_CHECK_LONG");
});
