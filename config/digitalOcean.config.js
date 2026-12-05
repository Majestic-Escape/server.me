require("dotenv").config();

// Batch P: the S3 client is built on first use, not at boot — the SDK is
// the single heaviest module in the function's cold start and only the
// upload/delete paths need it. Callers keep the same object shape.
let client = null;
function getS3() {
  if (!client) {
    // AWS SDK v3, aggregated client: the v2 method names, returning promises.
    const { S3 } = require("@aws-sdk/client-s3");
    // Photos moved to Cloudflare R2 (2026-12): S3_ENDPOINT is R2's S3 endpoint (region "auto", path-style
    // requests). Without it the client talks to DigitalOcean Spaces as before.
    const r2 = process.env.S3_ENDPOINT;
    client = new S3({
      endpoint: r2 || `https://${process.env.REGION}.digitaloceanspaces.com`,
      credentials: { accessKeyId: process.env.DO_SPACES_KEY, secretAccessKey: process.env.DO_SPACES_SECRET },
      region: r2 ? "auto" : process.env.REGION,
      forcePathStyle: !!r2,
      // Checksum headers only where S3 requires one (DeleteObjects), close to v2: R2 and Spaces both
      // refused the v3 upload defaults when they appeared (January 2025).
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return client;
}

// Lazy proxy: `s3.putObject(...)`, `s3.headObject(...)` etc. keep working
// unchanged; the real client appears on the first property access.
module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === "getS3") return getS3;
      if (typeof prop === "symbol" || prop === "then") return undefined;
      const s3 = getS3();
      const v = s3[prop];
      return typeof v === "function" ? v.bind(s3) : v;
    },
  },
);
