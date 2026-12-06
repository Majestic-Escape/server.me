// Refunds owed to guests: recorded once, settled until done.
//
// A closing decision (guest cancel or withdrawal, host decline or cancel, admin
// cancel, request expiry, a payment that landed on a booking that had already
// closed) records the obligation on the captured payment (owe). settle()
// completes it. It first asks Razorpay what was already refunded for that
// payment, so a retry after a crash or a timeout never refunds twice (Razorpay
// itself also refuses a refund above the captured amount), then refunds what is
// left at optimum speed. One settler at a time per payment: a lease with an
// owner token on the row; writes made under a lease only land while it is still
// held, and every gateway call times out well inside it. A failed attempt keeps
// the refund owed, schedules the next try and tells ops; sweep() retries the
// due ones, follows pending ones until the bank confirms or returns the money,
// tells a guest once their refund finally went through, and reminds ops once a
// day about anything still unresolved.
//
// Payment rows keep their old fields for the admin transactions page:
// status paid -> refunded, refundId, refundAmount, refundedAt.
const crypto = require("crypto");
const Booking = require("../models/Booking");
const Payment = require("../models/Payment");
const { getRazorpay } = require("./razorpayClient");
const emailer = require("../utils/sendEmail");
const attention = require("./attention");
const { stayDate } = require("../utils/paramsObject");

const MIN = 60_000;
const LEASE_MS = 5 * MIN;
const GATEWAY_TIMEOUT_MS = 20_000; // well inside the lease (and the cron run): a hung call never outlives its claim
const BACKOFF_MS = [15 * MIN, 60 * MIN, 4 * 60 * MIN, 12 * 60 * MIN];
const PENDING_CHECK_MS = 30 * MIN;
const DAY_MS = 24 * 60 * MIN;
const PENDING_STALE_MS = 7 * DAY_MS; // a bank that has not confirmed in a week needs a person
const MAX_BOUNCES = 3; // a bank that keeps returning the money needs a person, not more fees
const TELL_GRACE_MS = 10 * MIN; // the closing flow's own mail gets this long to go out first

const rupees = (paise) => `₹${(Number(paise || 0) / 100).toLocaleString("en-IN")}`;
const backoff = (attempts) => BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
const gatewayMessage = (err) => String((err && err.error && (err.error.description || err.error.reason)) || (err && err.message) || "unknown error").slice(0, 300);
const OVER_REFUND = /exceed|greater than|fully refunded|already been refunded/i;

// The speed asked for (Razorpay, pricing page 2026-12): "normal" is free and takes 5 to 7 working days;
// "optimum" is instant where the bank supports it (UPI, netbanking) and costs a small flat fee per instant refund
// (Rs 7.99 up to Rs 1,000, Rs 11.99 up to Rs 25,000, Rs 14.99 above; the fee comes back if it falls back to normal),
// otherwise normal. The Razorpay account's own default is also "Instant Refund".
// REFUND_SPEED sets it for every refund; REFUND_SPEED_GUEST_CANCEL overrides it for refunds the guest asked for
// (their own cancellation or a withdrawn request), so a host cancellation can stay instant while a guest's own
// cancellation is free. Anything else falls back to optimum, today's behaviour.
const SPEEDS = ["optimum", "normal"];
const GUEST_ASKED = ["guest_cancelled", "request_withdrawn"];
function refundSpeed(reason, env = process.env) {
  const pick = (v) => {
    const s = String(v || "").trim().toLowerCase();
    return SPEEDS.includes(s) ? s : null;
  };
  return (GUEST_ASKED.includes(reason) && pick(env.REFUND_SPEED_GUEST_CANCEL)) || pick(env.REFUND_SPEED) || "optimum";
}

// What the guest is told about when and where the money lands. `speed` is the speed Razorpay actually processed
// the refund at ("instant" | "normal" | null when unknown: never promise minutes then); `method` is the payment
// method the guest paid with.
const WHERE = { upi: "to the UPI account you paid from", card: "to the card you paid with", netbanking: "to the bank account you paid from", wallet: "to your wallet" };
function etaFor(speed, method) {
  return {
    where: WHERE[String(method || "").toLowerCase()] || "to your original payment method",
    eta: speed === "instant" ? "Instant refunds usually show up within minutes." : "It usually takes 5 to 7 working days to show in your account, depending on your bank.",
  };
}
const methodOf = (p) => (p && p.paymentMethod && p.paymentMethod !== "unknown" ? String(p.paymentMethod).toLowerCase() : null);

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms)))]).finally(() => clearTimeout(timer));
}

// What a payment's refund looks like to the rest of the app, or null when none is owed.
// A refund made before refundDue existed (status "refunded") reads as processed.
function view(payment) {
  if (!payment) return null;
  const due = payment.refundDue;
  if (!due || !due.status) {
    if (payment.status !== "refunded") return null;
    return { status: "processed", amountPaise: payment.refundAmount ?? payment.amount, refundId: payment.refundId || null, processedAt: payment.refundedAt || null, speed: null, method: methodOf(payment) };
  }
  return {
    status: due.status,
    reason: due.reason,
    amountPaise: due.amountPaise,
    refundId: payment.refundId || null,
    owedAt: due.owedAt || null,
    processedAt: due.processedAt || null,
    attempts: due.attempts || 0,
    lastError: due.lastError || null,
    speed: due.speed || null,
    method: methodOf(payment),
  };
}

// Records that this captured payment is owed back in full. The first decision
// wins: owing again (a replay, a second closer) changes nothing.
async function owe(paymentRowId, { reason, now = new Date() } = {}) {
  const p = await Payment.findById(paymentRowId).select("amount status paymentId refundDue").lean();
  if (!p) return null;
  if (!p.refundDue && p.status === "paid" && p.paymentId && Number(p.amount) > 0) {
    await Payment.updateOne(
      { _id: p._id, status: "paid", refundDue: { $exists: false } },
      { $set: { refundDue: { status: "owed", reason, amountPaise: p.amount, owedAt: now, attempts: 0, nextAttemptAt: now } } },
    );
  }
  return view(await Payment.findById(paymentRowId).lean());
}

// The booking row follows its own payment, or (a closed booking whose money
// was never linked: queued for review, or reached after it closed) the one
// refunded for it. A stray payment on a live booking never changes it.
const ownBooking = (payment) => ({
  _id: payment.bookingId,
  $or: [{ payment: payment._id }, { $and: [{ $or: [{ payment: null }, { payment: { $exists: false } }] }, { status: { $in: ["cancelled", "rejected"] } }] }],
});

async function markBookingRefunded(payment, amount, now) {
  try {
    await Booking.updateOne(ownBooking(payment), { $set: { paymentStatus: "refunded", refundAmount: amount / 100, updatedAt: now } });
  } catch (err) {
    console.error("[refunds] booking not marked refunded yet; the sweep re-syncs it", { bookingId: String(payment.bookingId), error: err.message });
  }
}

// A lease on a payment's refund, held by `token` until LEASE_MS from now.
const unleased = (now) => ({ $or: [{ "refundDue.lockedUntil": null }, { "refundDue.lockedUntil": { $lte: now } }] });
async function claim(paymentRowId, status, now) {
  const token = crypto.randomUUID();
  const doc = await Payment.findOneAndUpdate(
    { _id: paymentRowId, "refundDue.status": status, ...unleased(now) },
    { $set: { "refundDue.lockedUntil": new Date(now.getTime() + LEASE_MS), "refundDue.lockToken": token } },
    { new: true },
  ).lean();
  return doc ? { doc, token } : null;
}
const held = (doc, token) => ({ _id: doc._id, "refundDue.lockToken": token });
const RELEASE = { "refundDue.lockedUntil": null, "refundDue.lockToken": null };

// What Razorpay has refunded for this payment so far (failed refunds gave the money back).
async function coverage(payment) {
  // GET /refunds?payment_id= : the live key is refused GET /payments/:id/refunds
  // (403, 2026-11-30), and the SDK's refunds.all({ payment_id }) calls that one
  const listed = await withTimeout(getRazorpay().api.get({ url: "/refunds", data: { payment_id: payment.paymentId, count: 100 } }), GATEWAY_TIMEOUT_MS, "refund list");
  const live = ((listed && listed.items) || []).filter((r) => r && r.status !== "failed");
  const already = live.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const latest = live.sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0] || null;
  return { already, latest, covered: already >= payment.refundDue.amountPaise };
}

async function record(claimed, token, refund, now) {
  const status = refund.status === "processed" ? "processed" : "pending";
  const amount = claimed.refundDue.amountPaise;
  const write = () =>
    Payment.updateOne(
      { ...held(claimed, token), "refundDue.status": "owed" },
      {
        $set: {
          status: "refunded",
          paymentType: "refunded",
          refundId: refund.id,
          refundAmount: amount,
          refundedAt: now,
          "refundDue.status": status,
          "refundDue.speed": refund.speed_processed || null,
          "refundDue.lastError": null,
          "refundDue.checkedAt": now,
          ...(status === "processed" ? { "refundDue.processedAt": now } : {}),
          ...RELEASE,
        },
      },
    );
  let res;
  try {
    res = await write();
  } catch (err) {
    // The money has left at Razorpay: the record must follow. Once more now;
    // if that fails too, the refund stays "owed" under its lease and the next
    // sweep finds this refund at Razorpay (never a second one).
    console.error("[refunds] CRITICAL refund made at Razorpay but not recorded; retrying", { bookingId: String(claimed.bookingId), paymentId: claimed.paymentId, refundId: refund.id });
    try {
      res = await write();
    } catch (again) {
      console.error("[refunds] refund still not recorded; the sweep will reconcile it with Razorpay", { bookingId: String(claimed.bookingId), refundId: refund.id, error: again.message });
      return { status, amountPaise: amount, refundId: refund.id, reason: claimed.refundDue.reason, owedAt: claimed.refundDue.owedAt, processedAt: status === "processed" ? now : null, attempts: claimed.refundDue.attempts || 0, lastError: null, speed: refund.speed_processed || null, method: methodOf(claimed) };
    }
  }
  // Lost the lease meanwhile (a call slower than LEASE_MS): whoever holds it now
  // finds this refund at Razorpay and records it.
  if (res.modifiedCount === 1) await markBookingRefunded(claimed, amount, now);
  return view(await Payment.findById(claimed._id).lean());
}

async function failAttempt(claimed, token, err, now) {
  const attempts = (claimed.refundDue.attempts || 0) + 1;
  const message = gatewayMessage(err);
  const res = await Payment.updateOne(
    { ...held(claimed, token), "refundDue.status": "owed" },
    { $set: { "refundDue.attempts": attempts, "refundDue.lastError": `refund failed: ${message}`, "refundDue.nextAttemptAt": new Date(now.getTime() + backoff(attempts)), ...RELEASE } },
  );
  console.error("[refunds] attempt failed", { bookingId: String(claimed.bookingId), paymentId: claimed.paymentId, attempts, error: message });
  // ops hear about the first failure now; later ones go into the daily reminder
  if (res.modifiedCount === 1 && attempts === 1) {
    await attention.refundFailed({ bookingId: claimed.bookingId, paymentId: claimed.paymentId, amountPaise: claimed.refundDue.amountPaise, reason: claimed.refundDue.reason, gateway: message, retryAt: new Date(now.getTime() + backoff(attempts)) });
  }
  return { ...view(await Payment.findById(claimed._id).lean()), error: message };
}

// Tries to complete an owed refund now. Safe to call any number of times, concurrently.
async function settle(paymentRowId, { now = new Date() } = {}) {
  const c = await claim(paymentRowId, "owed", now);
  if (!c) return view(await Payment.findById(paymentRowId).lean());
  const { doc: claimed, token } = c;
  let refund;
  try {
    // Never refund blind: if this read fails, the attempt fails and is retried later.
    const cov = await coverage(claimed);
    if (cov.covered) {
      refund = cov.latest;
    } else {
      refund = await withTimeout(
        getRazorpay().payments.refund(claimed.paymentId, {
          amount: claimed.refundDue.amountPaise - cov.already,
          // "optimum": instant where the guest's bank supports it (flat fee per
          // refund, paid by us), otherwise Razorpay falls back to normal on its own.
          speed: refundSpeed(claimed.refundDue.reason),
          notes: { notes_key_1: "Full Refund", reason: claimed.refundDue.reason || "" },
          receipt: `Refund No. ${claimed.bookingId}`,
        }),
        GATEWAY_TIMEOUT_MS,
        "refund",
      );
      if (!refund || !refund.id) throw new Error("empty refund response");
      if (refund.status === "failed") throw new Error(`refund ${refund.id} failed`);
    }
  } catch (err) {
    // Razorpay refuses more than the captured amount: if that is why, another
    // refund (a parallel attempt, the dashboard) landed meanwhile. Record it.
    if (OVER_REFUND.test(gatewayMessage(err))) {
      try {
        const again = await coverage(claimed);
        if (again.covered) return record(claimed, token, again.latest, now);
      } catch {
        /* fall through: a failed attempt, retried later */
      }
    }
    return failAttempt(claimed, token, err, now);
  }
  return record(claimed, token, refund, now);
}

// A pending refund: has the bank confirmed it, or returned it (money back with us, so owed again)?
async function poll(paymentRowId, { now = new Date() } = {}) {
  const c = await claim(paymentRowId, "pending", now);
  if (!c) return view(await Payment.findById(paymentRowId).lean());
  const { doc: p, token } = c;
  let r;
  try {
    r = await withTimeout(getRazorpay().payments.fetchRefund(p.paymentId, p.refundId), GATEWAY_TIMEOUT_MS, "refund status");
  } catch (err) {
    await Payment.updateOne(held(p, token), { $set: { "refundDue.checkedAt": now, ...RELEASE } });
    return view(await Payment.findById(p._id).lean());
  }
  if (r && r.status === "processed") {
    // the speed Razorpay finally used (an instant refund that fell back to normal says so here)
    await Payment.updateOne({ ...held(p, token), "refundDue.status": "pending" }, { $set: { "refundDue.status": "processed", "refundDue.processedAt": now, "refundDue.checkedAt": now, "refundDue.speed": r.speed_processed || (p.refundDue && p.refundDue.speed) || null, ...RELEASE } });
  } else if (r && r.status === "failed") {
    const bounces = (p.refundDue.bounces || 0) + 1;
    const giveUp = bounces >= MAX_BOUNCES;
    const res = await Payment.updateOne(
      { ...held(p, token), "refundDue.status": "pending" },
      {
        $set: {
          status: "paid",
          paymentType: "pay-in",
          refundId: null,
          refundAmount: null,
          refundedAt: null,
          "refundDue.status": "owed",
          "refundDue.bounces": bounces,
          "refundDue.lastError": `refund failed: the bank returned refund ${p.refundId}${giveUp ? ` (${bounces} times: automatic retries stopped)` : ""}`,
          // every re-issue costs a fee: back off, and stop after MAX_BOUNCES (a person decides)
          "refundDue.nextAttemptAt": giveUp ? null : new Date(now.getTime() + backoff(bounces)),
          "refundDue.checkedAt": now,
          // the guest is told again once it does go out
          ...(p.refundDue.guestToldStatus ? { "refundDue.guestToldStatus": "owed" } : {}),
          ...RELEASE,
        },
      },
    );
    if (res.modifiedCount === 1) {
      await Booking.updateOne({ ...ownBooking(p), paymentStatus: "refunded" }, { $set: { paymentStatus: "paid", refundAmount: null, updatedAt: now } });
      await attention.refundFailed({ bookingId: p.bookingId, paymentId: p.paymentId, amountPaise: p.refundDue.amountPaise, reason: p.refundDue.reason, gateway: `the bank returned refund ${p.refundId}${giveUp ? `; that is ${bounces} times, so automatic retries have stopped and a person must settle it` : ""}`, retryAt: giveUp ? null : new Date(now.getTime() + backoff(bounces)) });
    }
  } else {
    await Payment.updateOne(held(p, token), { $set: { "refundDue.checkedAt": now, ...RELEASE } });
  }
  return view(await Payment.findById(p._id).lean());
}

// The guest was told this refund status (in a cancellation mail or on screen).
async function noteTold(paymentRowId, status) {
  if (!paymentRowId || !status) return;
  await Payment.updateOne({ _id: paymentRowId, "refundDue.status": { $exists: true } }, { $set: { "refundDue.guestToldStatus": status } });
}

async function mailGuest(payment, subject, text) {
  const booking = await Booking.findById(payment.bookingId).populate("userId propertyId").lean();
  const guest = booking && booking.userId;
  if (!guest || !guest.email) return false;
  const stay = booking.propertyId && booking.propertyId.title ? ` for ${booking.propertyId.title} (${stayDate(booking.checkIn)} to ${stayDate(booking.checkOut)})` : "";
  await emailer.sendHostNotification(guest.email, (guest.firstName || "").trim() || "there", `${text}\n\nThis is about your booking${stay}, booking ID ${booking._id}.`, { subject });
  return true;
}

// A guest told "owed" (or never told: their mail failed) hears once that the money went out;
// one told "on its way" (pending) hears once more when the bank completes it.
async function tellGuest(payment, now) {
  const claimed = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      "refundDue.status": { $in: ["pending", "processed"] },
      $or: [{ "refundDue.guestToldStatus": "owed" }, { "refundDue.guestToldStatus": null, "refundDue.owedAt": { $lte: new Date(now.getTime() - TELL_GRACE_MS) } }, { "refundDue.status": "processed", "refundDue.guestToldStatus": "pending" }],
    },
    { $set: { "refundDue.guestToldStatus": payment.refundDue.status } },
    { new: true },
  ).lean();
  if (!claimed) return false;
  const v = view(claimed);
  try {
    return await mailGuest(claimed, v.status === "processed" ? `Your refund of ${rupees(v.amountPaise)} has been sent` : `Your refund of ${rupees(v.amountPaise)} has been started`, refundText(v, "guest"));
  } catch (err) {
    // put it back so the next sweep tries again
    await Payment.updateOne({ _id: claimed._id }, { $set: { "refundDue.guestToldStatus": payment.refundDue.guestToldStatus ?? null } });
    console.error("[refunds] guest follow-up mail failed", err.message);
    return false;
  }
}

// Admin: the refund was made outside this system (bank transfer...). Refused
// while an attempt is running (it could pay the guest a second time).
async function dismiss(paymentRowId, { by, note, now = new Date() } = {}) {
  const done = await Payment.findOneAndUpdate(
    { _id: paymentRowId, "refundDue.status": "owed", ...unleased(now) },
    // the money left us another way: the payment and its booking read "refunded" like any other refund
    { $set: { status: "refunded", "refundDue.status": "dismissed", "refundDue.dismissedBy": String(by || ""), "refundDue.note": String(note || "").slice(0, 300), "refundDue.processedAt": now, ...RELEASE } },
    { new: true },
  ).lean();
  if (!done) {
    const current = await Payment.findById(paymentRowId).lean();
    return current && current.refundDue && current.refundDue.status === "owed" ? { ...view(current), busy: true } : view(current);
  }
  await Payment.updateOne({ _id: done._id }, { $set: { refundAmount: done.refundDue.amountPaise } });
  await markBookingRefunded(done, done.refundDue.amountPaise, now);
  if (done.refundDue.guestToldStatus) {
    try {
      await mailGuest(done, `About your refund of ${rupees(done.refundDue.amountPaise)}`, refundText(view(done), "guest"));
    } catch (err) {
      console.error("[refunds] dismissed-refund guest mail failed", err.message);
    }
  }
  return view(done);
}

// Maintenance (every clock tick): retry, follow up, tell, re-sync, remind. Bounded,
// idempotent, and one bad row never stops the rest.
async function sweep({ now = new Date(), budgetMs = 20_000, limit = 25 } = {}) {
  const stopAt = Date.now() + budgetMs;
  const summary = { settled: 0, stillOwed: 0, polled: 0, told: 0, resynced: 0, reminded: 0, errors: 0 };
  const each = async (rows, fn) => {
    for (const row of rows) {
      if (Date.now() > stopAt) break;
      try {
        await fn(row);
      } catch (err) {
        summary.errors += 1;
        console.error("[refunds] sweep item failed", String(row._id), err.message);
      }
    }
  };
  const due = await Payment.find({ "refundDue.status": "owed", "refundDue.nextAttemptAt": { $lte: now } }).sort({ "refundDue.nextAttemptAt": 1 }).limit(limit).select("_id").lean();
  await each(due, async ({ _id }) => {
    const r = await settle(_id, { now });
    if (r && r.status === "owed") summary.stillOwed += 1;
    else summary.settled += 1;
  });
  const pending = await Payment.find({ "refundDue.status": "pending", $or: [{ "refundDue.checkedAt": null }, { "refundDue.checkedAt": { $lte: new Date(now.getTime() - PENDING_CHECK_MS) } }] }).limit(limit).select("_id").lean();
  await each(pending, async ({ _id }) => {
    await poll(_id, { now });
    summary.polled += 1;
  });
  const toTell = await Payment.find({
    "refundDue.status": { $in: ["pending", "processed"] },
    $or: [{ "refundDue.guestToldStatus": "owed" }, { "refundDue.guestToldStatus": null, "refundDue.owedAt": { $lte: new Date(now.getTime() - TELL_GRACE_MS) } }, { "refundDue.status": "processed", "refundDue.guestToldStatus": "pending" }],
  })
    .limit(limit)
    .lean();
  await each(toTell, async (p) => {
    if (await tellGuest(p, now)) summary.told += 1;
  });
  // a refunded payment whose booking row was not updated (a write that failed)
  const recent = await Payment.find({ "refundDue.status": { $in: ["pending", "processed"] }, refundedAt: { $gte: new Date(now.getTime() - 7 * DAY_MS) } }).select("_id bookingId refundDue.amountPaise").limit(100).lean();
  await each(recent, async (p) => {
    const r = await Booking.updateOne({ ...ownBooking(p), paymentStatus: "paid", status: { $in: ["cancelled", "rejected"] } }, { $set: { paymentStatus: "refunded", refundAmount: p.refundDue.amountPaise / 100, updatedAt: now } });
    if (r.modifiedCount) summary.resynced += 1;
  });
  // unresolved: owed for a day, or pending at the bank for a week; one reminder, at most daily
  const stale = await Payment.find({
    $and: [
      { $or: [{ "refundDue.status": "owed", "refundDue.owedAt": { $lte: new Date(now.getTime() - DAY_MS) } }, { "refundDue.status": "pending", refundedAt: { $lte: new Date(now.getTime() - PENDING_STALE_MS) } }] },
      { $or: [{ "refundDue.alertedAt": null }, { "refundDue.alertedAt": { $lte: new Date(now.getTime() - DAY_MS) } }] },
    ],
  })
    .sort({ "refundDue.owedAt": 1 })
    .limit(50)
    .lean();
  if (stale.length) {
    const items = stale.map((p) => ({ bookingId: p.bookingId, paymentId: p.paymentId, amountPaise: p.refundDue.amountPaise, reason: p.refundDue.reason, status: p.refundDue.status, attempts: p.refundDue.attempts, lastError: p.refundDue.lastError, owedAt: p.refundDue.owedAt }));
    if (await attention.refundsStillOwed(items)) {
      await Payment.updateMany({ _id: { $in: stale.map((p) => p._id) } }, { $set: { "refundDue.alertedAt": now } });
      summary.reminded = stale.length;
    }
  }
  return summary;
}

// One sentence about the refund for a mail or a screen. audience: guest | host | admin.
// `refund` is view() output or null; `paid` says whether the guest paid at all;
// `unclear`: a refund is due but no captured payment was found to refund (ops are told).
function refundText(refund, audience = "guest", { paid = true, unclear = false } = {}) {
  if (unclear) {
    if (audience === "host") return "Our team is handling the guest's refund.";
    if (audience === "admin") return "A full refund is due, but no captured payment was found to refund: check this booking's payments.";
    return "A full refund is due. Our team is checking the payment for this booking and will email you about it.";
  }
  if (!refund) {
    if (!paid) return "";
    return audience === "guest" ? "No refund is due under this stay's cancellation policy." : "No refund was due under the stay's cancellation policy.";
  }
  const amount = rupees(refund.amountPaise);
  const ref = refund.refundId ? ` (refund ID ${refund.refundId})` : "";
  if (audience === "host") {
    if (refund.status === "dismissed") return `The guest's refund of ${amount} is being handled by our team.`;
    return refund.status === "processed" ? `The guest has been refunded ${amount} in full.` : `The guest is being refunded ${amount} in full.`;
  }
  if (audience === "admin") return `Refund ${refund.status}: ${amount}${ref}${refund.attempts ? `, ${refund.attempts} failed attempt(s), last error: ${refund.lastError}` : ""}.`;
  const when = etaFor(refund.speed, refund.method);
  if (refund.status === "processed") return `We've refunded ${amount} ${when.where}${ref}. ${when.eta}`;
  if (refund.status === "pending") return `Your refund of ${amount} has been started${ref}. It usually reaches your account within 5 to 7 working days.`;
  if (refund.status === "dismissed") return `Our team has settled your refund of ${amount} with you directly.`;
  return `You're owed a full refund of ${amount}. We couldn't send it just yet, so we're retrying automatically and our team has been told. You don't need to do anything.`;
}

module.exports = { owe, settle, poll, sweep, dismiss, noteTold, view, refundText, rupees, refundSpeed, etaFor };
