// The request a piece of work belongs to, for the admin logs (docs/admin-logs.md).
// middleware/requestLog.js runs the rest of the request inside `run()`, so code far from
// the request (the mail sender, the audit trail) can say which call caused it:
// `current()` is the live { rid, req } of the request being handled, or undefined in a
// background job. Nothing here is required for correctness: a missing context only
// means a log row has no "caused by" line.
const { AsyncLocalStorage } = require("node:async_hooks");

const storage = new AsyncLocalStorage();

/** Runs `fn` with `store` as the current request. */
const run = (store, fn) => storage.run(store, fn);
/** The request being handled, or undefined outside one. */
const current = () => storage.getStore();

module.exports = { run, current };
