// Batch P: cold-start hygiene — the S3 SDK and puppeteer are
// required where they are used, not here; the boot line below is the evidence.
const express = require("express");
const bodyParser = require("body-parser");
const mongoose = require("mongoose");

require("dotenv").config();
const app = express();
// Caddy on each server replaces X-Forwarded-For with the real client address
// and reaches the API over loopback (or the other server's Caddy over the
// private network): trusting exactly those hops makes req.ip the client.
app.set("trust proxy", process.env.TRUST_PROXY || "loopback, uniquelocal");

// Middleware
// app.use(cors());
// app.options("*", cors());

// app.use((req, res, next) => {
//   process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log(`${req.method} ${req.url} received`);
// }
//   next();
// });

// app.use(cors());
// app.options("*", cors());

// app.use((req, res, next) => {
//   process.env.ENV === 'dev' && if (process.env.NEXT_PUBLIC_ENV === "dev") {
//   console.log(`${req.method} ${req.url} received`);
// }
//   next();
// });

// const allowedOrigins = [
//   // "https://apidemo.digitap.work/validation/kyc/v1/pan-basic",
//   "https://user-navy-five.vercel.app",
//   "https://me-admin-swart.vercel.app",
//   "https://me-backend-one.vercel.app",
//   "http://localhost:3000",
//   "http://localhost:5005",
//   "http://localhost:3001",
//   "https://apidemo.digitap.work",
//   "https://svcdemo.digitap.work",
//   "https://svc.digitap.ai",
//   "https://api.digitap.ai",
//   "https://majestic-escape-host-properties.blr1.digitaloceanspaces.com/",
//   "https://apidemo.digitap.work/validation/kyc/v1",
//   "https://svcdemo.digitap.work/validation/kyb/v1",
//   "https://apidemo.digitap.work/ocr/v1",
//   "https://api.razorpay.com/v1",
//   "https://ifsc.razorpay.com",
//   "https://majesticescape.in",
//   "https://admin.majesticescape.in",
//   "https://user.me.coderelix.in",
//   "http://localhost:3002",
//   "https://admin.me.coderelix.in/",
//   "https://user.me.coderelix.in/",
// ];
const allowedOrigins = [
  ...(process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",")
    : []),
];
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Access-Control-Allow-Credentials", "true");
    res.header(
      "Access-Control-Allow-Methods",
      "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS",
    );
    res.header(
      "Access-Control-Allow-Headers",
      "Origin, X-Requested-With, Content-Type, Accept, Authorization",
    );
    // Browsers hide every non-safelisted response header from cross-origin
    // callers; the admin reads the server-mapped KYC download filename.
    res.header("Access-Control-Expose-Headers", "Content-Disposition");
    // The response now depends on the Origin: caches must key on it.
    res.header("Vary", "Origin");
  }
  // For OPTIONS requests, short-circuit and respond immediately:
  if (req.method === "OPTIONS") {
    return res.sendStatus(204); // No Content
  }
  next();
});

// No-cache middleware: ensure responses are not cached by clients or proxies
app.use((req, res, next) => {
  res.set(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate",
  );
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.set("Surrogate-Control", "no-store");
  next();
});

// API request log (docs/admin-logs.md): sampled, bounded, written in batches
// after the response; before the backstop so rate-limited requests are seen too.
app.use(require("./middleware/requestLog"));

// Per-client-IP backstop for every route (utils/rateLimit.js); after CORS so
// a browser can read the 429.
app.use(require("./utils/rateLimit").backstop);

const webhookRoutes = require("./routes/webhookRoutes");

app.use(
  "/api/v1/paymentforpayout",
  express.raw({ type: "application/json" }),
  webhookRoutes,
);

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

app.use(
  bodyParser.urlencoded({
    limit: "50mb",
    extended: true,
    parameterLimit: 500000,
  }),
);
app.use(bodyParser.json({ limit: "50mb" }));

// Contact lock-down backstop: every non-admin JSON response is sanitised
// (counterpart users → public fields, own record → no secrets, listings →
// no owner-only fields, no payment customer details) and fails closed.
const { piiResponseFilter } = require("./middleware/piiResponseFilter");
app.use(piiResponseFilter);

// Global error handler middleware
app.use((error, req, res, next) => {
  res.locals.logError = error; // for the request log (middleware/requestLog.js): what threw
  if (error instanceof SyntaxError && error.status === 413) {
    return res.status(413).json({
      status: "error",
      message: "Payload too large. Please reduce the size of your request.",
      details: {
        maxSize: "10mb",
        type: error.type,
        path: req.path,
      },
    });
  }

  // Handle other types of errors
  if (error.type === "entity.too.large") {
    return res.status(413).json({
      status: "error",
      message: "Request entity too large",
      details: {
        maxSize: "10mb",
        type: error.type,
        path: req.path,
      },
    });
  }

  // Default error handler for unhandled errors
  console.error("Unhandled error:", error);
  return res.status(500).json({
    status: "error",
    message: "Internal server error",
  });
});

// MongoDB connection function
const connectDB = async () => {
  try {
    // autoIndex is off: the booking/payment indexes are created only by
    // scripts/backfill-booking-nights.js at the planned point of the cutover
    // (a preview deployment or an early boot must never build them on the
    // live database) and verified below on every start.
    await mongoose.connect(process.env.DB_URI, { autoIndex: false });
    if (process.env.NEXT_PUBLIC_ENV === "dev") {
      console.log("MongoDB connected");
    }
    // Batch S: the double-booking / one-open-order invariants live in unique
    // indexes; make sure they exist (and shout if they do not).
    try {
      const { verifyRequiredIndexes } = require("./services/startupChecks");
      await Promise.all([
        require("./models/BookingNight").init(),
        require("./models/Payment").init(),
        require("./models/Booking").init(),
      ]).catch((err) => console.error("[startup] index build error:", err.message));
      await verifyRequiredIndexes();
      await require("./services/startupChecks").verifySyncGuardIndexes();
    } catch (err) {
      console.error("[startup] index verification failed:", err.message);
    }
    // The admin logs expire by TTL index; create it (not awaited: nothing waits for a log).
    require("./services/opsLog").ensureIndexes();
    // SyncGuard: an in-process clock only on long-running hosts that opt in
    // (SYNC_INPROCESS_INTERVAL_MS); never on Vercel (docs/syncguard.md §5).
    require("./services/calendarSync").startTicker();
  } catch (err) {
    console.error(`Error connecting to MongoDB: ${err.message}`);
    process.exit(1); // Exit process with failure
  }
};

connectDB();

// Import Routes
const authRoutes = require("./routes/authRoutes");
const accountsRoutes = require("./routes/accountsRoutes");
const propertyRoutes = require("./routes/propertyRoutes");
const placesRoutes = require("./routes/placesRoutes");
const blogRoutes = require("./routes/blogRoutes");
const registerRoutes = require("./routes/registerRoutes");
const propListingRoutes = require("./routes/propListingRoutes");
const loginRoutes = require("./routes/loginRoutes");
const newsletterRoutes = require("./routes/newsletterRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const hostProfileRoutes = require("./routes/hostProfileRoutes");
const hostUserRoutes = require("./routes/hostUserRoutes");
const guestRoutes = require("./routes/guestRoutes");
const bookingInterestRoutes = require("./routes/bookingInterestRoutes");
const kycRoutes = require("./routes/kycRoutes");
const uploadRoutes = require("./routes/uploadRoutes");
const adminRoutes = require("./routes/adminRoutes");
const bookingRoutes = require("./routes/bookingRoutes");
const reviewRoutes = require("./routes/reviewRoutes");
// const stayRoutes = require("./routes/stayRoutes");
const panKycRoutes = require("./routes/panKycRoutes");
const propertyRegistrationNoRoutes = require("./routes/propertyRegistrationNoRoutes");
const hostRoutes = require("./routes/hostRoutes");
const calendarSyncRoutes = require("./routes/calendarSyncRoutes");
const siteRoutes = require("./routes/siteRoutes");

// const voterKycRoutes = require("./routes/voterKycRoutes");
// const passportKycRoutes = require("./routes/passportKycRoutes");
// const gstKycRoutes = require("./routes/gstKycRoutes");
// const propertyRegistrationIdRoutes = require("./routes/propertyRegistrationIdRoutes");

// Routes
app.get("/", (req, res) => {
  res.status(200).json({
    status: "Majestic Escape backend is live",
    server: "Majestic Escape Server",
  });
});

app.use("/api/v1/register", registerRoutes);
app.use("/api/v1/login", loginRoutes);
app.use("/api/v1/properties", propertyRoutes);
app.use("/api/v1/places", placesRoutes);
app.use("/api/v1/blogs", blogRoutes);
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/prop-listing", propListingRoutes);
app.use("/api/v1/newsletter", newsletterRoutes);
app.use("/api/v1/payment", paymentRoutes);
app.use("/api/v1/host", hostProfileRoutes);
app.use("/api/v1/hosts", hostUserRoutes);
app.use("/api/v1/guests", guestRoutes);
app.use("/api/v1/booking-interest", bookingInterestRoutes);
app.use("/api/v1/accounts", accountsRoutes);
app.use("/api/v1/kyc", kycRoutes);
app.use("/api/v1/booking", bookingRoutes);
app.use("/api/v1/uploads", uploadRoutes);
// Admin-managed homepage banner (docs/site-hero.md) + website sections switches
app.use("/api/v1/site", siteRoutes);
// app.use("/api/v1/host-bank", uploadRoutes);
app.use("/api/v1/property-registration-no", propertyRegistrationNoRoutes);
// app.use("/api/v1/stay", stayRoutes);
app.use("/api/v1/review", reviewRoutes);
app.use("/api/v1/admin", adminRoutes);
// Platform email switch + log viewers (docs/admin-logs.md)
app.use("/api/v1/admin", require("./routes/adminOpsRoutes"));
app.use("/api/v1/hostData", hostRoutes);
// KYC Routes
app.use("/api/v1/pan-kyc", panKycRoutes);

// app.use("/api/v1/voter-kyc", voterKycRoutes);
// app.use("/api/v1/passport-kyc", passportKycRoutes);
// app.use("/api/v1/gst-kyc", gstKycRoutes);
// app.use("/api/v1/property-registration-id", propertyRegistrationIdRoutes);
app.use("/api/v1/calendarSync", calendarSyncRoutes);
// Global error handler
app.use((err, req, res, next) => {
  console.error("Global Error Handler:", err);
  res.status(500).json({
    success: false,
    code: "SERVER_ERROR",
    message: "An unexpected error occurred",
    statusCode: 500,
    requestType: "GLOBAL_ERROR_HANDLER",
  });
});

// Handle 404
app.use("*", (req, res) => {
  res.status(404).json({
    status: "404",
    error: "Route not found",
  });
});

// Start Server
const PORT = process.env.PORT || 5005;
const server = app.listen(PORT, ...(process.env.LISTEN_HOST ? [process.env.LISTEN_HOST] : []), () =>
  console.log(`Server running on port ${PORT}`),
);

// Handle Unhandled Rejections
process.on("unhandledRejection", (err) => {
  console.error(`Unhandled Rejection: ${err.message}`);
  server.close(() => process.exit(1));
});

// Exported for in-process integration tests (tests/batch-s).
// Vercel's Node runtime requires the module export itself to be the request
// handler (a function or an http.Server); an object export makes every
// invocation exit before handling the request ("Invalid export found").
// The Express app is a function; the test harness reads app/server off it.
module.exports = app;
module.exports.app = app;
module.exports.server = server;

console.log(`[boot] modules loaded in ${Math.round(process.uptime() * 1000)} ms`);
