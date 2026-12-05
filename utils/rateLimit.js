// Bot / abuse limits. The free tiers behind the API are what a bot burns:
// Brevo's 300 mails a day (sign-in codes included: when they run out nobody
// can sign in), Atlas M0 (100 ops/s, 512 MB) and Upstash.
//
// The client is req.ip: index.js trusts loopback and the private network, the
// hops Caddy uses (it replaces any client-sent X-Forwarded-For with the real
// address). Internal callers (the site's SSR, the support widget server, cron
// timers, Caddy's health checks) and RATE_LIMIT_ALLOW_IPS (the owner's test
// and automation machines) pass every limit here. Every number has an env
// override; 0 turns that limit off. Many Indian mobile users share one IPv4
// behind carrier NAT, hence the generous per-IP numbers.
//
// shortcut: limits are per IPv6 address, not per /64; key IPv6 by prefix if the load balancer ever takes IPv6.
const crypto = require("crypto");
const net = require("net");
const mongoose = require("mongoose");

function envNumber(name, fallback) {
  const raw = process.env[name];
  const value = raw === undefined || String(raw).trim() === "" ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function family(ip) {
  const v = net.isIP(String(ip || ""));
  return v === 6 ? "ipv6" : v === 4 ? "ipv4" : null;
}
function listed(list, ip) {
  const type = family(ip);
  return !!type && list.check(ip, type); // IPv4-mapped IPv6 matches the IPv4 rules
}

const INTERNAL = new net.BlockList();
for (const [address, prefix] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]]) INTERNAL.addSubnet(address, prefix, "ipv4");
INTERNAL.addAddress("::1", "ipv6");
INTERNAL.addSubnet("fc00::", 7, "ipv6");

const isInternal = (ip) => listed(INTERNAL, ip);

// "1.2.3.4, 10.0.0.0/8, 2001:db8::/32": exact addresses and CIDRs. Invalid
// entries are logged and skipped; this never throws.
function parseAllowList(text) {
  const list = new net.BlockList();
  for (const entry of String(text || "").split(",").map((e) => e.trim()).filter(Boolean)) {
    const [address, bits, extra] = entry.split("/");
    const type = family(address);
    try {
      if (!type || extra !== undefined || (bits !== undefined && !/^\d{1,3}$/.test(bits))) throw new Error("not an IP or CIDR");
      if (bits === undefined) list.addAddress(address, type);
      else list.addSubnet(address, Number(bits), type);
    } catch {
      console.error(`[rate-limit] RATE_LIMIT_ALLOW_IPS: ignoring invalid entry "${entry.slice(0, 80)}"`);
    }
  }
  return list;
}
const ALLOWED = parseAllowList(process.env.RATE_LIMIT_ALLOW_IPS);

const exempt = (ip) => isInternal(ip) || listed(ALLOWED, ip);

// --- shared counters (MongoDB, so both servers see the same numbers) -------
// One fixed window per key: { _id: key, count, resetAt }, one atomic update
// per hit (the window restarts once resetAt has passed; $$NOW is the
// database's clock, the same for both servers). The TTL index drops finished
// windows. Returns the seconds to wait when this hit is over `limit`, else 0.
// Fails open: a database blip must never stop a sign-in.
let indexAsked = false;
let failing = false;
async function overLimit(key, limit, windowMs) {
  if (!(limit > 0)) return 0;
  try {
    const counters = mongoose.connection.collection("rate_limits");
    if (!indexAsked) {
      indexAsked = true;
      counters.createIndex({ resetAt: 1 }, { expireAfterSeconds: 0 }).catch((err) => {
        indexAsked = false;
        console.error("[rate-limit] could not create the rate_limits TTL index:", err && err.message);
      });
    }
    const live = { $gt: ["$resetAt", "$$NOW"] };
    const doc = await counters.findOneAndUpdate(
      { _id: key },
      [{ $set: { count: { $cond: [live, { $add: ["$count", 1] }, 1] }, resetAt: { $cond: [live, "$resetAt", { $add: ["$$NOW", windowMs] }] } } }],
      { upsert: true, returnDocument: "after", includeResultMetadata: false },
    );
    failing = false;
    if (doc.count <= limit) return 0;
    return Math.max(1, Math.ceil((new Date(doc.resetAt).getTime() - Date.now()) / 1000));
  } catch (err) {
    if (!failing) console.error("[rate-limit] MongoDB counters unavailable, letting requests through:", err && err.message);
    failing = true;
    return 0;
  }
}

const HOUR = 60 * 60 * 1000;
const WAIT_A_MINUTE = "Please wait a minute before asking for another code.";
const TOO_MANY_CODES = "Too many codes requested. Please try again later.";

// A sign-in code is about to be mailed (login, registration send/resend,
// admin login): call it after the request's own checks, so a bad address or
// an unknown user never counts. Refusal → { retryAfter, code, message }.
async function codeSendLimit(req, email) {
  if (exempt(req.ip)) return null;
  // hashed: a fixed-size key, and no addresses stored in rate_limits
  const who = crypto.createHash("sha256").update(String(email || "").trim().toLowerCase()).digest("base64url");
  // the client's address first: a refused address stops before the mailbox's counters
  const checks = [
    [`otp-ip:${req.ip}`, envNumber("OTP_IP_PER_HOUR", 30), HOUR, "TOO_MANY_REQUESTS", TOO_MANY_CODES],
    [`otp-email-minute:${who}`, envNumber("OTP_EMAIL_PER_MINUTE", 1), 60 * 1000, "OTP_COOLDOWN", WAIT_A_MINUTE],
    [`otp-email-hour:${who}`, envNumber("OTP_EMAIL_PER_HOUR", 5), HOUR, "TOO_MANY_REQUESTS", TOO_MANY_CODES],
    [`otp-email-day:${who}`, envNumber("OTP_EMAIL_PER_DAY", 10), 24 * HOUR, "TOO_MANY_REQUESTS", TOO_MANY_CODES],
  ];
  for (const [key, limit, windowMs, code, message] of checks) {
    const retryAfter = await overLimit(key, limit, windowMs);
    if (retryAfter) return { retryAfter, code, message };
  }
  return null;
}

// One guess at a sign-in code (all three flows share the count).
async function codeVerifyLimit(req) {
  if (exempt(req.ip)) return null;
  const retryAfter = await overLimit(`otp-verify-ip:${req.ip}`, envNumber("OTP_VERIFY_IP_PER_HOUR", 60), HOUR);
  return retryAfter ? { retryAfter, code: "TOO_MANY_REQUESTS", message: "Too many attempts. Please try again later." } : null;
}

async function newsletterLimit(req) {
  if (exempt(req.ip)) return null;
  const retryAfter = await overLimit(`newsletter-ip:${req.ip}`, envNumber("NEWSLETTER_IP_PER_HOUR", 5), HOUR);
  return retryAfter ? { retryAfter, code: "TOO_MANY_REQUESTS", message: "Too many sign-ups from this connection. Please try again later." } : null;
}

// 429 in the calling controller's own error shape (`fields` = its envelope).
function refuse(res, refusal, fields = {}) {
  res.set("Retry-After", String(refusal.retryAfter));
  return res.status(429).json({ ...fields, success: false, code: refusal.code, message: refusal.message, statusCode: 429 });
}

// --- per-process backstop (memory) -----------------------------------------
// Every route: RATE_LIMIT_PER_MINUTE per client IP; the public search,
// places and check-dates reads also RATE_LIMIT_SEARCH_PER_MINUTE. Fixed
// one-minute windows, swept every minute. Each server counts its own share.
const SEARCH = /^\/api\/v1\/(?:properties\/search-properties|places\/|booking\/check-dates\/)/i;
const windows = new Map(); // `${bucket}:${ip}` → { count, resetAt }
setInterval(() => {
  const now = Date.now();
  for (const [key, w] of windows) if (w.resetAt <= now) windows.delete(key);
}, 60 * 1000).unref();

function bump(key, limit, now) {
  if (!(limit > 0)) return 0;
  let w = windows.get(key);
  if (!w || w.resetAt <= now) windows.set(key, (w = { count: 0, resetAt: now + 60 * 1000 }));
  w.count += 1;
  return w.count > limit ? Math.max(1, Math.ceil((w.resetAt - now) / 1000)) : 0;
}

function backstop(req, res, next) {
  const ip = req.ip;
  if (exempt(ip)) return next();
  const now = Date.now();
  const retryAfter =
    bump(`all:${ip}`, envNumber("RATE_LIMIT_PER_MINUTE", 600), now) ||
    (SEARCH.test(req.path) ? bump(`search:${ip}`, envNumber("RATE_LIMIT_SEARCH_PER_MINUTE", 120), now) : 0);
  if (!retryAfter) return next();
  res.set("Retry-After", String(retryAfter));
  return res.status(429).json({ success: false, code: "TOO_MANY_REQUESTS", message: "Too many requests. Please wait a minute and try again.", statusCode: 429 });
}

module.exports = { envNumber, isInternal, codeSendLimit, codeVerifyLimit, newsletterLimit, refuse, backstop };
