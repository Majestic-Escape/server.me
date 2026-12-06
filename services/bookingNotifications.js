// Email / invoice side effects of the booking lifecycle, extracted from the
// old controller bodies so the template ids and attachments stay exactly as
// they were. Recipients always come from the booking's populated user/host
// documents — never from the request body.
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const { sendEmail, sendHostNotification } = require("../utils/sendEmail");
const { changeToUpperCase } = require("../utils/convertToUpperCase");
const { paramsToObject, stayDate } = require("../utils/paramsObject");
const refunds = require("./refunds");
const generateInvoiceHTML = require("../utils/generateInvoiceHTML");
const generateInvoicePDF = (html) => require("../utils/generateInvoicePDF")(html); // Batch P: lazy (puppeteer + chromium)
const { generateBookingGuestListHTML } = require("../utils/generateBookingGuestList");
const { calTax } = require("../utils/tax");
const Booking = require("../models/Booking");
const Payment = require("../models/Payment");

// Brevo booking templates, v2 (2026-11-30): the same mails, carrying the
// actual refund outcome (params.refundText), the host contact on the guest's
// confirmation, no "message the host" (messaging is off), no blank contact
// lines and no promise of a PDF that is not attached. Old id -> v2 id; the old
// templates are left untouched for any code still running on them.
const TEMPLATE_V2 = { 8: 54, 10: 55, 11: 56, 13: 57, 14: 58, 15: 59, 16: 60, 17: 61, 19: 62, 20: 63, 21: 64, 22: 65, 31: 66, 32: 67, 33: 68, 34: 69, 35: 70, 42: 71 };
const tpl = (id) => TEMPLATE_V2[id] || id;
// (tests) the template a sent id stands for
const logicalTemplate = (id) => Number(Object.keys(TEMPLATE_V2).find((k) => TEMPLATE_V2[k] === Number(id)) || id);

const TERMINAL_STATUSES = ["rejected", "cancelled"];
const adminEmails = () =>
  String(process.env.ADMIN_EMAIL || "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
const baseUrl = () => process.env.NEXTAUTH_URL;

const REVEAL_NONE = { contact: false, street: false };
const REVEAL_VOUCHER = { contact: true, street: true };

// Contact lock-down: each recipient gets their own full name, the
// counterpart's FIRST name, and - for the confirmation emails of a confirmed,
// paid booking and for every admin email - the voucher data (counterpart
// contact, exact street). Pending / rejected / cancelled emails carry no
// contact details and no street.
function fullName(u) {
  return `${u?.firstName || ""} ${u?.lastName || ""}`.trim();
}
function firstName(u, fallback) {
  return (u?.firstName || "").trim() || fallback;
}
function paramsFor(booking, recipient, reveal = REVEAL_NONE) {
  const guest = booking.userId;
  const host = booking.hostId;
  let userName;
  let hostName;
  if (recipient === "guest") {
    userName = fullName(guest);
    hostName = firstName(host, "your host");
  } else if (recipient === "host") {
    userName = firstName(guest, "your guest");
    hostName = fullName(host);
  } else {
    userName = fullName(guest);
    hostName = fullName(host);
  }
  return paramsToObject(userName, hostName, booking, recipient === "admin" ? REVEAL_VOUCHER : reveal);
}
function names(booking, reveal = REVEAL_NONE, payment = null) {
  const out = {
    userName: changeToUpperCase(fullName(booking.userId)),
    hostName: changeToUpperCase(fullName(booking.hostId)),
    guest: paramsFor(booking, "guest", reveal),
    host: paramsFor(booking, "host", reveal),
    admin: paramsFor(booking, "admin"),
  };
  // a booking not linked to its payment row yet: the id comes from the payment found for it
  const pid = payment && payment.paymentId;
  if (pid) for (const k of ["guest", "host", "admin"]) if (!out[k].paymentId) out[k].paymentId = pid;
  return out;
}

// One notification step = several independent mails (guest, host, each
// admin). Every mail is attempted whatever happens to the others, and each
// delivered mail is recorded on the booking (notifications.sent), so a failed
// step can be retried without mailing anyone twice. Throws, after trying all
// of them, if any mail is still undelivered.
const adminItems = (templateId, params) => adminEmails().map((email) => ({ key: `admin:${email}`, to: email, templateId, params }));
async function deliver(booking, flow, items) {
  const sent = new Set((booking.notifications && booking.notifications.sent) || []);
  const failed = [];
  await Promise.all(
    items.map(async (it) => {
      const key = `${flow}:${it.key}`;
      if (sent.has(key)) return;
      if (!it.to) return;
      try {
        // a template mail, or a plain server-built one (`notification`)
        if (it.notification) await sendHostNotification(it.to, it.notification.firstName, it.notification.message, it.notification);
        else await sendEmail(it.to, it.templateId, it.params, it.attachments || []);
      } catch (err) {
        failed.push(`${it.templateId || "notification"}->${it.key}: ${err.message}`);
        return;
      }
      try {
        await Booking.updateOne({ _id: booking._id }, { $addToSet: { "notifications.sent": key } });
      } catch (err) {
        console.error("[notify] sent but not recorded", key, err.message); // worst case: one duplicate on a retry
      }
    }),
  );
  if (failed.length) throw new Error(`${flow}: mail not delivered (${failed.join("; ")})`);
}
const anyPending = (booking, flow, keys) => {
  const sent = (booking.notifications && booking.notifications.sent) || [];
  return keys.some((k) => !sent.includes(`${flow}:${k}`));
};
const adminKeys = () => adminEmails().map((e) => `admin:${e}`);

// Builds the invoice + guest-list PDFs (unchanged pipeline) and returns the
// attachment arrays plus a cleanup function.
async function buildAttachments(booking, payment) {
  // Platform emails switched off (services/emailControl.js): these mails are dropped, so two headless-Chromium
  // renders per booking would be pure waste of CPU and memory.
  if (!(await require("./emailControl").getState()).enabled) return { invoiceAttachment: [], guestListOnlyAttachment: [], cleanup: async () => {} };
  const tax = calTax(booking).toLocaleString();
  const invoiceHtml = generateInvoiceHTML(booking, payment, tax);
  const guestListHtml = generateBookingGuestListHTML(booking);
  const pdfBuffer = await generateInvoicePDF(invoiceHtml);
  const guestListPdfBuffer = await generateInvoicePDF(guestListHtml);
  const invoicesDir = process.env.NEXT_PUBLIC_ENV === "dev" ? path.join(__dirname, "/..") : "/tmp";
  if (!fs.existsSync(invoicesDir)) fs.mkdirSync(invoicesDir, { recursive: true });
  const filePath = path.join(invoicesDir, `invoice-${booking._id}.pdf`);
  const guestListFilePath = path.join(invoicesDir, `guestlist-${booking._id}.pdf`);
  fs.writeFileSync(filePath, pdfBuffer);
  fs.writeFileSync(guestListFilePath, guestListPdfBuffer);
  const invoiceAttachment = [
    { name: `invoice-${booking._id}.pdf`, content: fs.readFileSync(filePath).toString("base64"), type: "application/pdf" },
  ];
  const guestListOnlyAttachment = [
    { name: `guest-list-${booking._id}.pdf`, content: fs.readFileSync(guestListFilePath).toString("base64"), type: "application/pdf" },
  ];
  const cleanup = async () => {
    for (const f of [filePath, guestListFilePath]) {
      try {
        await fs.promises.unlink(f);
      } catch (err) {
        console.error("Failed to delete PDF file:", err.message);
      }
    }
  };
  return { invoiceAttachment, guestListOnlyAttachment, cleanup };
}

// After a successful payment (old /booking/updateStatus body).
//   manual (host approval needed): host 8, admins 9, user 42
//   instant:                       host 34 (+guest list), user 35 (+invoice), admins 36
async function notifyPaid(booking, payment, { manual }) {
  if (manual) {
    // pending host approval: no contact details, no street
    const p = names(booking, REVEAL_NONE, payment);
    await deliver(booking, "paid", [
      { key: "host", to: booking.hostId.email, templateId: tpl(8), params: p.host },
      ...adminItems(9, p.admin),
      { key: "guest", to: booking.userId.email, templateId: tpl(42), params: p.guest },
    ]);
    return;
  }
  // instant booking confirmed by the payment: the voucher emails
  const p = names(booking, REVEAL_VOUCHER, payment);
  if (!anyPending(booking, "paid", ["host", "guest", ...adminKeys()])) return; // nothing left to send: no PDFs either
  const { invoiceAttachment, guestListOnlyAttachment, cleanup } = await buildAttachments(booking, payment);
  try {
    await deliver(booking, "paid", [
      { key: "host", to: booking.hostId.email, templateId: tpl(34), params: p.host, attachments: guestListOnlyAttachment },
      { key: "guest", to: booking.userId.email, templateId: tpl(35), params: p.guest, attachments: invoiceAttachment },
      ...adminItems(36, p.admin),
    ]);
  } finally {
    await cleanup();
  }
}

function reviewParams(booking, bookingId) {
  const token = jwt.sign({ bookingId }, process.env.JWT_SECRET, { expiresIn: "14d" });
  return {
    userName: firstName(booking.userId, "Guest"),
    hostName: firstName(booking.hostId, "Host"),
    propertyTitle: `${booking.propertyId?.title || ""}`,
    userUrl: `${baseUrl()}/rating?token=${token}&booking=${bookingId}`,
    hostUrl: `${baseUrl()}/rating?token=${token}&booking=${bookingId}`,
  };
}

async function scheduleReviewEmails(booking) {
  // Agenda is lazily required: it opens its own DB connection on import.
  const agenda = require("../utils/agenda");
  const params = reviewParams(booking, String(booking._id));
  const delayMs = new Date(booking.checkOut).getTime() + 5 * 60 * 60 * 1000 - Date.now();
  const delaySeconds = process.env.ENV === "dev" ? 40 : Math.max(0, Math.round(delayMs / 1000));
  await agenda.schedule(`${delaySeconds} seconds`, "sendReviewEmail", {
    userEmail: booking.userId.email,
    hostEmail: booking.hostId.email,
    params,
    bookingStatus: booking.status,
    bookingId: String(booking._id), // the job re-checks the live status (utils/agenda.js)
  });
}

// Host confirmed a (paid, manual) booking: user 10 (+invoice), host 19
// (+guest list), admins 18, then the post-checkout review reminder.
async function notifyHostConfirmed(booking, payment) {
  // host approved a paid booking: the voucher emails
  const p = names(booking, REVEAL_VOUCHER, payment);
  if (anyPending(booking, "confirmed", ["guest", "host", ...adminKeys()])) {
    const { invoiceAttachment, guestListOnlyAttachment, cleanup } = await buildAttachments(booking, payment);
    try {
      await deliver(booking, "confirmed", [
        { key: "guest", to: booking.userId.email, templateId: tpl(10), params: p.guest, attachments: invoiceAttachment },
        { key: "host", to: booking.hostId.email, templateId: tpl(19), params: p.host, attachments: guestListOnlyAttachment },
        ...adminItems(18, p.admin),
      ]);
    } finally {
      await cleanup();
    }
  }
  await scheduleReviewEmails(booking);
}

// Instant booking confirmed by payment: only the review reminder (as before).
async function notifyInstantConfirmed(booking) {
  await scheduleReviewEmails(booking);
}

// Cancellation flows. ctx = { refund: refunds.view() | null, paid }: every
// mail says what actually happened to the money (refundText), never a
// promise the system did not keep.
function withRefund(p, ctx) {
  if (!ctx) return p;
  const status = ctx.refund ? ctx.refund.status : ctx.paid ? "none" : "unpaid";
  const amount = ctx.refund ? (Number(ctx.refund.amountPaise) / 100).toLocaleString("en-IN") : "";
  const one = (params, audience) => ({ ...params, refundStatus: status, refundAmount: amount, refundText: refunds.refundText(ctx.refund, audience, { paid: ctx.paid, unclear: ctx.unclear }) });
  return { ...p, guest: one(p.guest, "guest"), host: one(p.host, "host"), admin: one(p.admin, "admin") };
}
async function notifyHostRejected(booking, ctx) {
  const p = withRefund(names(booking), ctx);
  await deliver(booking, "rejected", [
    { key: "guest", to: booking.userId.email, templateId: tpl(11), params: p.guest },
    ...adminItems(tpl(16), p.admin),
    { key: "host", to: booking.hostId.email, templateId: tpl(17), params: p.host },
  ]);
}
async function notifyAdminCancelled(booking, ctx) {
  const p = withRefund(names(booking), ctx);
  await deliver(booking, "admin-cancelled", [
    { key: "guest", to: booking.userId.email, templateId: tpl(32), params: p.guest },
    ...adminItems(tpl(31), p.admin),
    { key: "host", to: booking.hostId.email, templateId: tpl(33), params: p.host },
  ]);
}
async function notifyHostTerminated(booking, ctx) {
  const p = withRefund(names(booking), ctx);
  await deliver(booking, "host-terminated", [
    { key: "guest", to: booking.userId.email, templateId: tpl(13), params: p.guest },
    { key: "host", to: booking.hostId.email, templateId: tpl(14), params: p.host },
    ...adminItems(tpl(15), p.admin),
  ]);
}
async function notifyUserTerminated(booking, ctx) {
  const p = withRefund(names(booking), ctx);
  await deliver(booking, "user-terminated", [
    { key: "guest", to: booking.userId.email, templateId: tpl(22), params: p.guest },
    { key: "host", to: booking.hostId.email, templateId: tpl(20), params: p.host },
    ...adminItems(tpl(21), p.admin),
  ]);
}

// ---------------------------------------------------------------------------
// Plain server-built mails for the request deadline and for money that
// arrived after a booking closed (no Brevo template: versioned with the code).
// ---------------------------------------------------------------------------
const istDeadline = (d) => `${new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })} IST`;
function facts(booking) {
  return {
    id: String(booking._id),
    title: (booking.propertyId && booking.propertyId.title) || "your stay",
    from: stayDate(booking.checkIn),
    to: stayDate(booking.checkOut),
    guestFirst: firstName(booking.userId, "your guest"),
    hostFirst: firstName(booking.hostId, "the host"),
  };
}
const hostLink = () => ({ ctaUrl: `${baseUrl()}/host/dashboard/bookings`, ctaLabel: "Open your bookings" });
const adminNote = (booking, f, text) => adminEmails().map((email) => ({ key: `admin:${email}`, to: email, notification: { firstName: "Admin", subject: text.subject, message: `Booking ${f.id}: ${f.title}, ${f.from} to ${f.to}, guest ${fullName(booking.userId)}, host ${fullName(booking.hostId)}.\n\n${text.message}` } }));

async function notifyRequestExpired(booking, ctx) {
  const f = facts(booking);
  const deadline = booking.requestExpiresAt ? istDeadline(booking.requestExpiresAt) : "the deadline";
  await deliver(booking, "request-expired", [
    {
      key: "guest",
      to: booking.userId.email,
      notification: {
        firstName: firstName(booking.userId, "there"),
        subject: `Your request for ${f.title} expired`,
        message: `Your request to stay at ${f.title} from ${f.from} to ${f.to} expired because ${f.hostFirst} didn't reply in time.\n\n${refunds.refundText(ctx.refund, "guest", { paid: ctx.paid, unclear: ctx.unclear })}\n\nYou can look for another stay on Majestic Escape. Booking ID ${f.id}.`,
      },
    },
    {
      key: "host",
      to: booking.hostId.email,
      notification: {
        firstName: firstName(booking.hostId, "there"),
        subject: `A booking request for ${f.title} expired`,
        message: `The request from ${f.guestFirst} to stay at ${f.title} from ${f.from} to ${f.to} expired because it wasn't answered by ${deadline}. ${refunds.refundText(ctx.refund, "host", { paid: ctx.paid, unclear: ctx.unclear })} The dates are open again.\n\nAnswering requests within 24 hours keeps guests happy and your listing visible. Booking ID ${f.id}.`,
        ...hostLink(),
      },
    },
    ...adminNote(booking, f, { subject: `Request expired unanswered: booking ${f.id}`, message: `The host did not answer by ${deadline}. ${refunds.refundText(ctx.refund, "admin", { paid: ctx.paid, unclear: ctx.unclear })}` }),
  ]);
}

async function notifyRequestReminder(booking) {
  const f = facts(booking);
  await deliver(booking, "request-reminder", [
    {
      key: "host",
      to: booking.hostId.email,
      notification: {
        firstName: firstName(booking.hostId, "there"),
        subject: `Please respond to ${f.guestFirst}'s request for ${f.title}`,
        message: `${f.guestFirst} asked to stay at ${f.title} from ${f.from} to ${f.to} and has already paid. Please accept or decline by ${istDeadline(booking.requestExpiresAt)}.\n\nIf you don't respond by then, the request expires and the guest is refunded in full. Booking ID ${f.id}.`,
        ...hostLink(),
      },
    },
  ]);
}

// An admin moved a booking (bookingController.modifyBooking): the guest and the
// host get the new dates, the admins template 40, the previous host (a move to
// another host's listing) a short note. A unique flow per change: every change is told.
async function notifyDatesChanged(booking, before) {
  const f = facts(booking);
  const sameTitle = !before.title || before.title === f.title;
  const was = `${stayDate(before.checkIn)} to ${stayDate(before.checkOut)}${sameTitle ? "" : ` at ${before.title}`}`;
  const people = `${booking.adults || 0} adult${booking.adults === 1 ? "" : "s"}${booking.children ? ` and ${booking.children} child${booking.children === 1 ? "" : "ren"}` : ""}`;
  // only the head count changed: say that, not "new dates"
  const moved = !sameTitle || new Date(before.checkIn).getTime() !== new Date(booking.checkIn).getTime() || new Date(before.checkOut).getTime() !== new Date(booking.checkOut).getTime();
  const items = [
    {
      key: "guest",
      to: booking.userId.email,
      notification: moved
        ? {
            firstName: firstName(booking.userId, "there"),
            subject: `New dates for your stay at ${f.title}`,
            message: `Our team has changed your booking. Your new dates are ${f.from} to ${f.to} at ${f.title} (before: ${was}), for ${people}. What you paid stays the same.\n\nIf these dates don't work for you, write to info@majesticescape.in. Booking ID ${f.id}.`,
          }
        : {
            firstName: firstName(booking.userId, "there"),
            subject: `Your booking at ${f.title} was updated`,
            message: `Our team has updated your booking at ${f.title} from ${f.from} to ${f.to}: it is now for ${people}. Your dates and what you paid stay the same.\n\nIf this isn't right, write to info@majesticescape.in. Booking ID ${f.id}.`,
          },
    },
    {
      key: "host",
      to: booking.hostId.email,
      notification: moved
        ? {
            firstName: firstName(booking.hostId, "there"),
            subject: `New dates for a booking at ${f.title}`,
            message: `Our team has changed a booking at ${f.title}. The new dates are ${f.from} to ${f.to} (before: ${was}), for ${f.guestFirst}, ${people}. Your calendar already shows the new dates. Booking ID ${f.id}.`,
            ...hostLink(),
          }
        : {
            firstName: firstName(booking.hostId, "there"),
            subject: `A booking at ${f.title} was updated`,
            message: `Our team has updated ${f.guestFirst}'s booking at ${f.title} from ${f.from} to ${f.to}: it is now for ${people}. The dates stay the same. Booking ID ${f.id}.`,
            ...hostLink(),
          },
    },
    ...adminItems(40, names(booking).admin),
  ];
  if (before.hostId && String(before.hostId) !== String(booking.hostId && booking.hostId._id)) {
    const previous = await require("../models/User").findById(before.hostId).select("email firstName").lean();
    if (previous && previous.email) {
      items.push({ key: "previous-host", to: previous.email, notification: { firstName: firstName(previous, "there"), subject: `A booking moved to another stay`, message: `Our team moved booking ${f.id} (${was}) to another stay. Those dates are open on your calendar again.` } });
    }
  }
  // one flow per change (the change's own time: every admin change sets updatedAt), so a retry of
  // the same change never mails twice and a later change (dates or only guests) is always told
  await deliver(booking, `dates-changed-${new Date(booking.updatedAt || Date.now()).getTime()}`, items);
}

const CLOSED_PHRASE = { hold_expired: "expired (the time to complete payment had run out)", rejected: "been declined" };
// ctx.kind: "closed" (the booking cannot go ahead) | "extra" (a second payment; the booking is unaffected)
async function notifyLateCapture(booking, ctx) {
  const f = facts(booking);
  const amount = refunds.rupees(ctx.amountPaise);
  const closed = ctx.kind !== "extra";
  const phrase = CLOSED_PHRASE[booking.closedReason] || CLOSED_PHRASE[booking.status] || "been cancelled";
  const guestMessage = closed
    ? `We received your payment of ${amount} for ${f.title} (${f.from} to ${f.to}), but this booking had already ${phrase} before the payment came through, so it can't go ahead.\n\n${refunds.refundText(ctx.refund, "guest")}\n\nIf you'd still like to stay, please book again. Booking ID ${f.id}.`
    : `We received an extra payment of ${amount} for your booking at ${f.title} (${f.from} to ${f.to}). Your booking is not affected, and this extra payment is being returned in full.\n\n${refunds.refundText(ctx.refund, "guest")}\n\nBooking ID ${f.id}.`;
  // one flow per payment: a booking can (rarely) receive more than one stray payment
  await deliver(booking, `late-capture-${ctx.paymentId || "payment"}`, [
    {
      key: "guest",
      to: booking.userId.email,
      notification: { firstName: firstName(booking.userId, "there"), subject: closed ? `Your payment for ${f.title} is being refunded` : `Your extra payment for ${f.title} is being refunded`, message: guestMessage },
    },
    ...adminNote(booking, f, {
      subject: closed ? `Payment after the booking closed: booking ${f.id}` : `Extra payment refunded: booking ${f.id}`,
      message: `${closed ? `A payment of ${amount} (payment ${ctx.paymentId || "-"}) landed after the booking had closed (${booking.closedReason || booking.status}). The booking stays closed and its nights stay free.` : `An extra payment of ${amount} (payment ${ctx.paymentId || "-"}) arrived for this booking. The booking is unaffected.`} ${refunds.refundText(ctx.refund, "admin")}`,
    }),
  ]);
}

// ---------------------------------------------------------------------------
// Exactly-once delivery used by every trigger: the browser's follow-up calls,
// the Razorpay webhook (the guest may have closed the tab) and the recovery
// sweep. The claim (notifications.paidAt / confirmedAt) is taken first and
// given back if a mail could not be delivered, so the next trigger resumes —
// notifications.sent keeps it from repeating the mails that did go out.
// A claim is also a lease: a delivery cut off part-way (function killed,
// redeploy, crash) never gives its claim back, so once the lease runs out the
// next trigger takes it over. Known limit, accepted: a mail Brevo accepted
// just before the cut-off but not yet recorded (or a review reminder scheduled
// just before it) goes out once more; one duplicate beats a lost confirmation.
// ---------------------------------------------------------------------------
const POPULATE = "userId hostId propertyId payment";
const isManual = (booking) => !!(booking.propertyId && booking.propertyId.bookingType && booking.propertyId.bookingType.manual);
// Longer than any run can last (Vercel 300 s, Lambda at most 900 s), so a live delivery is never taken over.
const CLAIM_LEASE_MS = 20 * 60 * 1000;

// step: "paid" | "confirmed". A fresh claim, or one whose lease ran out; a
// taken-over claim keeps its first time (the calendar echo check reads paidAt).
// The claim also needs the booking still open: `booking` may have been read before a cancel landed.
async function claimStep(booking, step) {
  const at = `notifications.${step}At`;
  const lease = `notifications.${step}LeaseUntil`;
  const now = new Date();
  const until = new Date(now.getTime() + CLAIM_LEASE_MS);
  const open = { _id: booking._id, status: { $nin: TERMINAL_STATUSES } };
  const claimed =
    (await Booking.findOneAndUpdate({ ...open, [at]: null }, { $set: { [at]: now, [lease]: until } })) ||
    (await Booking.findOneAndUpdate({ ...open, [lease]: { $lt: now } }, { $set: { [lease]: until } }));
  if (claimed) return null;
  return (await Booking.exists({ _id: booking._id, status: { $in: TERMINAL_STATUSES } })) ? { skipped: true } : { alreadyNotified: true };
}
const finishStep = (booking, step) => Booking.updateOne({ _id: booking._id }, { $unset: { [`notifications.${step}LeaseUntil`]: 1 } });
const releaseStep = (booking, step) => Booking.updateOne({ _id: booking._id }, { $set: { [`notifications.${step}At`]: null }, $unset: { [`notifications.${step}LeaseUntil`]: 1 } });
// still to do: never claimed, or claimed by a delivery that was cut off
const stepDue = (booking, step) => {
  const n = booking.notifications || {};
  return !n[`${step}At`] || (!!n[`${step}LeaseUntil`] && new Date(n[`${step}LeaseUntil`]) < new Date());
};

async function runStep(booking, step, send, what) {
  const refused = await claimStep(booking, step);
  if (refused) return refused;
  try {
    await send();
  } catch (err) {
    console.error(`${what} failed`, err.message);
    await releaseStep(booking, step);
    return { error: "NOTIFY_FAILED" };
  }
  await finishStep(booking, step);
  return { sent: true };
}

async function deliverPaid(booking) {
  // a booking closed meanwhile never gets its "booked" mails (nor the host's contact)
  if (TERMINAL_STATUSES.includes(booking.status)) return { skipped: true };
  const payment = booking.payment || (await Payment.findOne({ bookingId: booking._id, status: { $in: ["paid", "refund initiated", "refunded"] } }));
  if (!payment) return { error: "PAYMENT_NOT_FOUND" };
  return runStep(booking, "paid", () => notifyPaid(booking, payment, { manual: isManual(booking) }), "notifyPaid");
}

async function deliverInstantConfirmed(booking) {
  return runStep(booking, "confirmed", () => notifyInstantConfirmed(booking), "notifyInstantConfirmed");
}

async function deliverHostConfirmed(booking, payment) {
  return runStep(booking, "confirmed", () => notifyHostConfirmed(booking, payment), "notifyHostConfirmed");
}

// A payment landed without the guest's browser reporting back (webhook) or
// a mail step failed: run every outstanding step of the booking.
async function deliverOutstanding(bookingId) {
  const booking = await Booking.findById(bookingId).populate(POPULATE);
  if (!booking || booking.action !== "user" || booking.paymentStatus !== "paid" || booking.needsAttention || TERMINAL_STATUSES.includes(booking.status)) return { skipped: true };
  const out = {};
  if (stepDue(booking, "paid")) out.paid = await deliverPaid(booking);
  if (booking.status === "confirmed" && stepDue(booking, "confirmed")) {
    if (isManual(booking)) {
      const payment = booking.payment || (await Payment.findOne({ bookingId: booking._id, status: { $in: ["paid", "refund initiated", "refunded"] } }));
      if (payment) out.confirmed = await deliverHostConfirmed(booking, payment);
    } else {
      out.confirmed = await deliverInstantConfirmed(booking);
    }
  }
  return out;
}

// Recovery sweep (GET /booking/cron/notify-sweep): paid, still-live bookings
// of the last few days whose mails never (fully) went out — the guest closed
// the page after paying, or the mail provider was down. Bounded on purpose:
// never older bookings (they predate the claim flags), never past stays.
const SWEEP_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
async function sweepUnsent({ limit = 25, budgetMs = 45_000, graceMs = Number(process.env.NOTIFY_SWEEP_GRACE_MS ?? 10 * 60 * 1000), now = new Date() } = {}) {
  const rows = await Booking.find({
    action: "user",
    source: "local",
    paymentStatus: "paid",
    needsAttention: null,
    status: { $in: ["pending", "confirmed"] },
    checkOut: { $gt: now },
    updatedAt: { $gte: new Date(now.getTime() - SWEEP_WINDOW_MS), $lte: new Date(now.getTime() - graceMs) },
    $or: [
      { "notifications.paidAt": null },
      { "notifications.paidLeaseUntil": { $lt: now } },
      { status: "confirmed", "notifications.confirmedAt": null },
      { status: "confirmed", "notifications.confirmedLeaseUntil": { $lt: now } },
    ],
  })
    .sort({ updatedAt: 1 })
    .limit(limit)
    .select("_id")
    .lean();
  const summary = { found: rows.length, completed: 0, failed: 0, deferred: 0 };
  const stopAt = Date.now() + budgetMs; // PDFs take seconds each; the rest waits for the next run
  for (const row of rows) {
    if (Date.now() > stopAt) {
      summary.deferred += 1;
      continue;
    }
    try {
      const r = await deliverOutstanding(row._id);
      const bad = Object.values(r).some((x) => x && x.error);
      summary[bad ? "failed" : "completed"] += 1;
    } catch (err) {
      summary.failed += 1;
      console.error("[notify-sweep] booking failed", String(row._id), err.message);
    }
  }
  return summary;
}

module.exports = {
  deliverPaid,
  deliverInstantConfirmed,
  deliverHostConfirmed,
  deliverOutstanding,
  sweepUnsent,
  notifyPaid,
  notifyHostConfirmed,
  notifyInstantConfirmed,
  notifyHostRejected,
  notifyAdminCancelled,
  notifyHostTerminated,
  notifyUserTerminated,
  notifyRequestExpired,
  notifyRequestReminder,
  notifyLateCapture,
  notifyDatesChanged,
  TEMPLATE_V2,
  logicalTemplate,
};
