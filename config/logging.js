// Retention and write budgets of the admin logs (docs/admin-logs.md). The
// database behind the API is a free Atlas tier (100 ops/s, 512 MB), so every
// log has an expiry and a daily write cap. Every number has an env override.
const DAY_SECONDS = 24 * 60 * 60;

function num(name, fallback) {
  const raw = process.env[name];
  const value = raw === undefined || String(raw).trim() === "" ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Rows older than this are deleted by MongoDB itself (TTL index on `at`).
// Read once, when the models load; services/opsLog.js ensureIndexes() applies a changed value on the next start.
const ttlSeconds = {
  requests: Math.max(1, num("REQUEST_LOG_TTL_DAYS", 7)) * DAY_SECONDS,
  emails: Math.max(1, num("EMAIL_LOG_TTL_DAYS", 30)) * DAY_SECONDS,
  webhooks: Math.max(1, num("WEBHOOK_LOG_TTL_DAYS", 90)) * DAY_SECONDS,
};

module.exports = { num, ttlSeconds, DAY_SECONDS };
