const axios = require("axios");
require("dotenv").config();
const emailControl = require("../services/emailControl");
const opsLog = require("../services/opsLog");

// Configuration constants
const BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";
const DEFAULT_SENDER = {
  name: process.env.EMAIL_SENDER_NAME || "Majestic Escape",
  email: process.env.EMAIL_SENDER_ADDRESS || "notify@majesticescape.in",
};

// Reserved names (RFC 2606/6761) can never receive mail. Staging and tests use them and share
// the production Brevo key, so sending would only burn the daily quota (it ran out on 2026-11-28).
const RESERVED_DOMAIN = /(^|\.)(invalid|test|example|localhost)$|^example\.(com|net|org)$/i;
// Staging only (never set in production): EMAIL_ALLOWLIST="a@x.com,*@y.com"
// sends real mail to those recipients alone; everyone else is skipped like a
// reserved domain, so test traffic can never reach a real person.
function notAllowListed(email) {
  if (process.env.EMAIL_ALLOWLIST === undefined) return false; // not set (production): no allowlist
  const rules = String(process.env.EMAIL_ALLOWLIST).split(",").map((r) => r.trim().toLowerCase()).filter(Boolean);
  if (!rules.length) return true; // set but empty: a safety net fails closed
  const e = String(email || "").trim().toLowerCase();
  return !rules.some((r) => (r.startsWith("*@") ? e.endsWith(r.slice(1)) : e === r));
}
function isUndeliverable(email) {
  return RESERVED_DOMAIN.test(String(email || "").split("@").pop().trim()) || notAllowListed(email);
}
function skipUndeliverable(recipientEmail) {
  console.log("Email skipped, reserved test domain:", { recipient: recipientEmail });
  return { skipped: true, recipientEmail };
}

// A guest or host sign-in code was refused by the platform email switch: the
// caller must tell the person (HTTP 503 EMAIL_PAUSED), not pretend it was sent.
class EmailPausedError extends Error {
  constructor(reason) {
    super("Sign-in emails are paused");
    this.name = "EmailPausedError";
    this.code = "EMAIL_PAUSED";
    this.reason = reason;
  }
}

// The one place that talks to Brevo: every sender builds its request and calls
// this. In order:
//  1. a reserved test address / a staging allow-list miss is skipped;
//  2. the platform email switch (services/emailControl.js) may block it:
//     ordinary mail is dropped, never queued, and the caller gets
//     { skipped: true, reason }; a guest/host sign-in code throws EmailPausedError;
//  3. the test seam (`seam`, EMAIL_DISABLED=1, never set in a deployment) records instead of sending;
//  4. Brevo is called, with a timeout.
// Each attempt writes one email-log row (services/opsLog.js): to, from, what it was (a
// template's values or a notification's text), what the provider answered and which call
// caused it. Never a sign-in code (those mails keep no values), a token or an attachment's bytes.
// kind: "template" | "notification" | "code" | "admin_code" (admin sign-in codes are never blocked)
async function deliver({ to, kind, templateId = null, subject = null, attachments = 0, payload, errorPrefix = "Failed to send email", seam = null }) {
  const started = Date.now();
  const sender = payload && payload.sender;
  const content = kind === "template" ? { params: payload && payload.params } : kind === "notification" ? { text: payload && payload.textContent } : {};
  const from = sender && sender.email ? `${sender.name ? `${sender.name} ` : ""}<${sender.email}>` : undefined;
  const note = (status, extra = {}) => opsLog.logEmail({ to, kind, templateId, subject, attachments, status, ms: Date.now() - started, from, ...content, ...extra });
  const seamed = process.env.EMAIL_DISABLED === "1" && typeof seam === "function";
  if (!seamed && isUndeliverable(to)) {
    note("skipped", { reason: "test_address" });
    return skipUndeliverable(to);
  }
  const verdict = emailControl.decide(await emailControl.getState(), kind);
  if (!verdict.allowed) {
    note("blocked", { reason: verdict.reason });
    console.log("Email blocked by the platform email switch:", { kind, reason: verdict.reason });
    if (kind === "code") throw new EmailPausedError(verdict.reason);
    return { skipped: true, reason: verdict.reason, recipientEmail: to };
  }
  if (seamed) {
    const out = seam();
    note("sent", { provider: "test" });
    return out;
  }
  try {
    // Make API request to Brevo
    const response = await axios.post(BREVO_API_URL, payload, {
      headers: {
        accept: "application/json",
        "api-key": process.env.BREVO_API_KEY,
        "content-type": "application/json",
      },
      // A hung provider must fail the one mail (which is then retried), not hold the request until the platform kills it.
      timeout: Number(process.env.EMAIL_TIMEOUT_MS) || 15000,
    });

    console.log("Email sent successfully:", {
      messageId: response.data.messageId,
      recipient: to,
      ...(kind === "notification" ? { kind } : {}),
    });
    note("sent", { messageId: response.data && response.data.messageId, httpStatus: response.status });
    return response.data;
  } catch (error) {
    const reason = error.response?.data?.message || error.message;
    // Enhanced error logging
    console.error("Error sending email:", {
      status: error.response?.status,
      message: reason,
      recipient: to,
      ...(kind === "notification" ? { kind } : {}),
    });
    note("failed", { httpStatus: error.response?.status, error: reason, errorCode: error.response?.data?.code });
    throw new Error(`${errorPrefix}: ${reason}`);
  }
}

// Ask BEFORE saving a code, creating an account or counting against the
// person's hourly allowance: while the platform email switch pauses guest and
// host sign-in codes, a request must cost and leave nothing behind. null = go
// ahead; otherwise the 503 body to answer with. Admin codes are never paused,
// and a reserved test address is skipped later exactly as before.
const SIGN_IN_PAUSED = Object.freeze({ success: false, code: "EMAIL_PAUSED", message: "Sign-in codes can't be sent right now. Please try again later.", statusCode: 503 });
async function signInRefusal(email, { admin = false } = {}) {
  if (admin || isUndeliverable(email)) return null;
  const verdict = emailControl.decide(await emailControl.getState(), "code");
  if (verdict.allowed) return null;
  // the refusal happens before deliver() is reached, so it is logged here: the email log shows who could not sign in
  opsLog.logEmail({ to: email, kind: "code", status: "blocked", reason: verdict.reason });
  return { ...SIGN_IN_PAUSED };
}

async function sendEmail(recipientEmail, templateId, params, attachments = []) {
  // Prepare the request payload for Brevo API
  const requestPayload = {
    sender: DEFAULT_SENDER,
    to: [{ email: recipientEmail }],
    templateId: parseInt(templateId),
    params: params,
  };

  if (attachments.length > 0) {
    requestPayload.attachment = attachments;
  }

  return deliver({
    to: recipientEmail,
    kind: "template",
    templateId: requestPayload.templateId,
    attachments: attachments.length,
    payload: requestPayload,
    // Test seam (never set in a deployment): record instead of sending.
    seam: () => {
      sendEmail.sent = sendEmail.sent || [];
      sendEmail.sent.push({ recipientEmail, templateId: Number(templateId), attachments: attachments.length, params });
      return { skipped: true, recipientEmail, templateId };
    },
  });
}

// ---------------------------------------------------------------------------
// Plain notifications (ops alerts, SyncGuard host notices, admin → host
// messages). These used Brevo template HOST_NOTIFICATION_TEMPLATE_ID || 2,
// but template 2 is the guest WELCOME mail and never renders
// params.message: every alert arrived as "Welcome to Majestic Escape! Hi
// Admin" with the actual text missing (seen in production on a failed
// refund, 2026-10-15). The mail is now built here and sent as Brevo
// htmlContent + textContent: no template id to mis-point, versioned with the
// code, and the text is HTML-escaped (it carries gateway / calendar strings).
// ---------------------------------------------------------------------------
const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// One header line; Brevo rejects nothing here but a CR/LF must never reach a header.
const oneLine = (value, max = 150) => String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);

const SUPPORT_EMAIL = "info@majesticescape.in";

function notificationHtml({ firstName, message, tag, ctaUrl, ctaLabel }) {
  const paragraphs = String(message ?? "")
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#1E1E1E;">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  const badge = tag
    ? `<tr><td style="padding:0 32px 8px;"><span style="display:inline-block;padding:4px 10px;border-radius:999px;background:#FDECEC;color:#B42318;font-size:12px;font-weight:600;letter-spacing:.02em;">${escapeHtml(tag)}</span></td></tr>`
    : "";
  const cta =
    ctaUrl && /^https:\/\//.test(ctaUrl)
      ? `<tr><td style="padding:0 32px 24px;"><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:12px 22px;border-radius:999px;background:#36621F;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;">${escapeHtml(ctaLabel || "Open Majestic Escape")}</a></td></tr>`
      : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>Majestic Escape</title></head>
<body style="margin:0;padding:0;background:#F3F4F1;font-family:Poppins,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F4F1;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #E4E7E0;">
<tr><td style="background:#36621F;padding:20px 32px;"><span style="font-size:18px;font-weight:700;color:#ffffff;letter-spacing:.01em;">Majestic Escape</span></td></tr>
<tr><td style="height:24px;line-height:24px;">&nbsp;</td></tr>
${badge}
<tr><td style="padding:0 32px 8px;"><p style="margin:0 0 16px;font-size:16px;font-weight:600;color:#1E1E1E;">Hi ${escapeHtml(firstName || "there")},</p>${paragraphs}</td></tr>
${cta}
<tr><td style="padding:16px 32px 24px;border-top:1px solid #EEF0EC;"><p style="margin:0;font-size:12px;line-height:1.6;color:#5F6368;">This is an automated message from Majestic Escape. Questions? Write to <a href="mailto:${SUPPORT_EMAIL}" style="color:#36621F;">${SUPPORT_EMAIL}</a>.</p></td></tr>
</table>
</td></tr></table>
</body></html>`;
}

function notificationText({ firstName, message, ctaUrl, ctaLabel }) {
  return [
    `Hi ${firstName || "there"},`,
    "",
    String(message ?? ""),
    ...(ctaUrl ? ["", `${ctaLabel || "Open Majestic Escape"}: ${ctaUrl}`] : []),
    "",
    `This is an automated message from Majestic Escape. Questions? Write to ${SUPPORT_EMAIL}.`,
  ].join("\n");
}

/**
 * @param {string} recipientEmail
 * @param {string} firstName   greeting name ("Admin" for ops alerts)
 * @param {string} message     plain text; blank lines start a new paragraph
 * @param {{subject?: string, tag?: string, ctaUrl?: string, ctaLabel?: string}} [opts]
 *   tag: a short red label above the text (e.g. "Action needed");
 *   ctaUrl: an https link shown as a button.
 */
async function sendHostNotification(recipientEmail, firstName, message, opts = {}) {
  const subject = oneLine(opts.subject) || "A message from Majestic Escape";
  const ctaUrl = opts.ctaUrl && /^https:\/\//.test(opts.ctaUrl) ? opts.ctaUrl : null;
  const view = { firstName, message, tag: opts.tag ? oneLine(opts.tag, 40) : null, ctaUrl, ctaLabel: opts.ctaLabel ? oneLine(opts.ctaLabel, 40) : null };
  return deliver({
    to: recipientEmail,
    kind: "notification",
    subject,
    payload: {
      sender: DEFAULT_SENDER,
      to: [{ email: recipientEmail }],
      subject,
      htmlContent: notificationHtml(view),
      textContent: notificationText(view),
      tags: ["notification"],
    },
    seam: () => {
      sendEmail.sent = sendEmail.sent || [];
      sendEmail.sent.push({ recipientEmail, templateId: null, kind: "notification", subject, params: { firstName, message }, html: notificationHtml(view) });
      return { skipped: true, recipientEmail, kind: "notification" };
    },
  });
}

module.exports = {
  isUndeliverable,
  skipUndeliverable,
  deliver,
  signInRefusal,
  SIGN_IN_PAUSED,
  EmailPausedError,
  DEFAULT_SENDER,
  sendEmail,
  sendHostNotification,
  // exported for tests
  notificationHtml,
};
