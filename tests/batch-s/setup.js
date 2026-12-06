// In-process test harness: an isolated MongoDB (mongodb-memory-server as a
// single-node replica set, so multi-document transactions run for real), the
// real Express app from index.js, the mock Razorpay gateway, the in-memory
// Spaces/KYC-provider fakes and recorded emails. Nothing here touches any real
// database, bucket or gateway.
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

let mongod;
let started;

// E2E_REAL_SPACES=1 (the homepage-banner QA run only): real DigitalOcean
// Spaces instead of the in-memory fake — the DO_SPACES_* / REGION values come
// from the caller's environment and nothing else changes (the database is
// still the in-memory one). tests/batch-s/e2e-server.js refuses this mode
// unless SITE_HERO_PREFIX is a _qa/site/hero/<run>/ prefix.
const REAL_SPACES = process.env.E2E_REAL_SPACES === "1";

// Real credentials never run as production, never outside a QA banner
// prefix, and every write is confined to _qa/ at the storage layer
// (storage.writeAllowed) — for ANY test file or server that uses this
// harness, not only the e2e server.
function assertRealSpacesSafe() {
  if (!REAL_SPACES) return;
  if (!/^_qa\/site\/hero\/[a-z0-9-]{1,40}\/$/.test(process.env.SITE_HERO_PREFIX || "")) throw new Error("E2E_REAL_SPACES=1 needs SITE_HERO_PREFIX=_qa/site/hero/<run>/");
  if (process.env.SITE_HERO_PRODUCTION === "1" || process.env.VERCEL_ENV === "production" || process.env.VERCEL) throw new Error("E2E_REAL_SPACES=1 must not run as production (SITE_HERO_PRODUCTION / VERCEL_ENV / VERCEL)");
}

async function start() {
  if (started) return started;
  assertRealSpacesSafe();
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = mongod.getUri("batch_s_test");
  Object.assign(process.env, {
    DB_URI: uri,
    PORT: process.env.E2E_PORT || "0",
    JWT_SECRET: "test-jwt-secret",
    RAZORPAY_MOCK: "1",
    SPACES_MOCK: REAL_SPACES ? "0" : "1",
    KYC_PROVIDER_MOCK: "1",
    // Batch P: catalogue notifications are recorded, not sent; the fresh
    // secret exists so the authenticated bypass can be exercised.
    // (the e2e server sets LISTING_CHANGE_MOCK=0 + SITE_REVALIDATE_URL to drive the real site route)
    LISTING_CHANGE_MOCK: process.env.LISTING_CHANGE_MOCK === "0" ? "0" : "1",
    CATALOGUE_FRESH_SECRET: "test-fresh-secret",
    RAZORPAY_KEY_ID: "rzp_test_mock",
    RAZORPAY_KEY_SECRET: "mock_secret_key",
    RAZORPAY_WEBHOOK_KEY: "mock_webhook_secret",
    RAZORPAY_API: "http://localhost:1",
    ADMIN_EMAIL: "admin1@test.local,admin2@test.local",
    MODERATE_POLICY_DAYS: "5",
    FLEXIBLE_POLICY_DAYS: "24",
    CRON_SECRET: "test-cron-secret",
    NEXTAUTH_URL: "http://localhost:3000",
    EMAIL_DISABLED: "1",
    INVOICE_PDF_DISABLED: "1",
    BOOKING_HOLD_MINUTES: "30",
    OPS_FLAG_CACHE_MS: "0",
    // the platform email switch is read from the database on every send
    EMAIL_CONTROL_CACHE_MS: "0",
    // the API request log is off unless a test turns it on (request-log.test.js; the full suite also runs once with it on)
    REQUEST_LOG: process.env.REQUEST_LOG || "off",
    // The in-process catalogue cache (utils/httpCache.js memoryCache) would
    // answer reads across the direct database writes these suites make;
    // memory-cache.test.js turns it on for itself.
    API_CACHE_MAX_ENTRIES: "0",
    NEXT_PUBLIC_ENV: "test",
    // Non-secret placeholders the app constructs clients from at import time.
    ...(REAL_SPACES
      ? { SPACES_WRITE_PREFIX: "_qa/" }
      : {
          DO_SPACES_ENDPOINT: "https://blr1.digitaloceanspaces.com",
          DO_SPACES_KEY: "test",
          DO_SPACES_SECRET: "test",
          DO_SPACES_BUCKET: "test-bucket",
          REGION: "blr1",
        }),
    BREVO_API_KEY: "disabled",
    // a second e2e stack (other ports) passes its own site/admin origins
    ALLOWED_ORIGINS: process.env.E2E_ALLOWED_ORIGINS || "http://localhost:3000,http://localhost:3001",
    PUBLIC_HOSTNAME: "http://127.0.0.1",
    MAJESTIC_COMMISSION: "12",
    HOST_COMMISSION_OFFER: "0",
    ADMIN_ACCOUNT: "acc_test",
  });
  const { app, server } = require("../../index.js");
  await new Promise((resolve) => {
    if (server.listening) return resolve();
    server.on("listening", resolve);
  });
  // wait for mongoose + index builds
  for (let i = 0; i < 100 && mongoose.connection.readyState !== 1; i++) await sleep(50);
  // The app no longer builds indexes on boot (autoIndex: false); the test
  // database gets them the way production does — explicitly.
  await Promise.all([
    require("../../models/BookingNight").syncIndexes(),
    require("../../models/Payment").syncIndexes(),
    require("../../models/Booking").syncIndexes(),
    require("../../models/HostPayout").syncIndexes(),
    // Batch A2: the schema's unique email/phone indexes and the admin-tools
    // indexes (kyclogs, adminauditlogs) exist in production; tests need them
    // to exercise the same duplicate-key and query paths.
    require("../../models/User").syncIndexes(),
    require("../../models/KycLogs").createIndexes(),
    require("../../models/AdminAuditLog").createIndexes(),
    require("../../models/ListingProperty").createIndexes(), // Batch P
    // SyncGuard: production gets these from scripts/syncguard-migrate.js --create-indexes
    require("../../models/ExternalCalendar").syncIndexes(),
    require("../../models/CalendarSyncLog").syncIndexes(),
  ]);
  const port = server.address().port;
  started = { app, server, baseUrl: `http://127.0.0.1:${port}/api/v1`, uri };
  return started;
}

async function stop() {
  if (!started) return;
  await new Promise((r) => started.server.close(r));
  await mongoose.disconnect();
  await mongod.stop();
  started = null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function baseUrl() {
  return started.baseUrl;
}

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${started.baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  const text = await res.text();
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

// --- fixtures ------------------------------------------------------------
const User = require("../../models/User");
const Admin = require("../../models/Admin");
const ListingProperty = require("../../models/ListingProperty");

let seq = 0;
async function makeUser(overrides = {}) {
  seq += 1;
  const user = await User.create({
    firstName: `User${seq}`,
    lastName: "Test",
    email: `user${seq}@test.local`,
    phoneNumber: `9000000${String(seq).padStart(3, "0")}`,
    dob: new Date("1990-01-01T00:00:00.000Z"),
    role: "user",
    ...overrides,
  });
  return user;
}
function userToken(user, extra = {}) {
  return jwt.sign(
    { userId: String(user._id), firstName: user.firstName, tokenVersion: user.tokenVersion || 0, admin: 0, ...extra },
    process.env.JWT_SECRET,
    { expiresIn: "1h" },
  );
}
async function makeAdmin(overrides = {}) {
  seq += 1;
  const admin = await Admin.create({
    firstName: `Admin${seq}`,
    lastName: "Test",
    email: `admin${seq}@test.local`,
    phoneNumber: `8000000${String(seq).padStart(3, "0")}`,
    ...overrides,
  });
  return admin;
}
function adminToken(admin) {
  // Exactly the claims adminController issues: no `admin` flag at all.
  return jwt.sign({ userId: String(admin._id), firstName: admin.firstName }, process.env.JWT_SECRET, { expiresIn: "1h" });
}
async function makeListing(host, overrides = {}) {
  seq += 1;
  return ListingProperty.create({
    title: `Listing ${seq}`,
    host: host._id,
    hostEmail: host.email,
    basePrice: 9000,
    guests: 4,
    status: "active",
    bookingType: { manual: false },
    cancellationType: { flexible: true },
    checkinTime: "15",
    checkoutTime: "11",
    ...overrides,
  });
}
// YYYY-MM-DD strings n days from today (UTC), like the checkout link sends
function day(offset) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
function bookingBody(listing, { checkIn, checkOut, adults = 2, children = 0, infants = 0, ...rest } = {}) {
  return {
    propertyId: String(listing._id),
    checkIn: `${checkIn}T00:00:00.000Z`,
    checkOut: `${checkOut}T00:00:00.000Z`,
    guests: adults + children,
    adults,
    children,
    infants,
    currency: "INR",
    guestData: { adults: [{ name: "Guest One", age: 30 }], children: [] },
    ...rest,
  };
}
function razorpay() {
  return require("../../services/razorpayClient").getRazorpay();
}
function payoutGateway() {
  return require("../../services/payoutGateway").getPayoutGateway();
}
function signature(orderId, paymentId, secret = process.env.RAZORPAY_KEY_SECRET) {
  return require("crypto").createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
}
function sentEmails() {
  const { sendEmail } = require("../../utils/sendEmail");
  return sendEmail.sent || [];
}
function resetEmails() {
  const { sendEmail } = require("../../utils/sendEmail");
  sendEmail.sent = [];
}

module.exports = {
  start, stop, api, sleep, baseUrl,
  appInstance: () => started && started.app,
  makeUser, userToken, makeAdmin, adminToken, makeListing, day, bookingBody,
  razorpay, payoutGateway, signature, sentEmails, resetEmails,
};
