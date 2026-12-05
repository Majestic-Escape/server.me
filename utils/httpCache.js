// Batch P — edge caching for the public catalogue reads (home lists, search,
// city counts) and nothing else.
//
// index.js stamps `no-store` on every response first; the three catalogue
// controllers opt in here, and only for a 200. Browsers keep revalidating
// (max-age=0 + Express ETags → 304), Vercel's edge keeps a copy for 5 minutes
// and serves it stale for 2 more while it refreshes. CDN-Cache-Control (not
// Vercel-CDN-Cache-Control) is used on purpose: it is forwarded downstream,
// so the customer site's edge — which proxies /api/v1/* through an external
// rewrite — caches the same response too. The `listings` tag is what the
// change notifications purge (services/listingChanged.js); a purge marks
// entries stale, it does not delete them: the next request may still see
// the old copy while the edge refreshes, the one after is fresh.
//
// `?fresh=1` is the site server's way to bypass the cache when it
// regenerates a page after a purge. It needs the shared secret; without it
// the answer is 400 (a status the edge never stores), so the parameter can
// neither prime a stale entry the site would then hit nor hand anyone a free
// cache bypass.
//
// Since 2026-12-05 the API runs on our own servers, with no edge in front:
// memoryCache (below) keeps that copy in the API process instead.
const crypto = require("crypto");
const http = require("http");
const { envNumber } = require("./rateLimit");

const CDN_DIRECTIVE = "public, s-maxage=300, stale-while-revalidate=120";
const BROWSER_DIRECTIVE = "public, max-age=0, must-revalidate";
const TAG = "listings";

function sha(s) {
  return crypto.createHash("sha256").update(String(s)).digest();
}

function freshSecretOk(req) {
  const secret = process.env.CATALOGUE_FRESH_SECRET;
  const given = req.get("x-catalogue-fresh");
  if (!secret || !given) return false;
  return crypto.timingSafeEqual(sha(given), sha(secret));
}

function disabled() {
  return process.env.CATALOGUE_CACHE_DISABLED === "1";
}

// Call at the top of a catalogue handler. Returns false when the request
// has already been answered (invalid `fresh`), true otherwise. With
// `cacheable: false` (date-filtered search) the global no-store stands.
// `tag` names what a purge must drop (the homepage hero uses "site-hero").
function catalogueCache(req, res, { cacheable = true, tag = TAG } = {}) {
  if (Object.prototype.hasOwnProperty.call(req.query, "fresh")) {
    if (!freshSecretOk(req)) {
      res.status(400).json({
        success: false,
        code: "FRESH_NOT_ALLOWED",
        message: "fresh is reserved for the site server",
        statusCode: 400,
      });
      return false;
    }
    res.set("Cache-Control", "no-store");
    res.set("Vary", "Origin");
    return true;
  }
  if (!cacheable || disabled()) return true;
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode === 200) {
      res.set({
        "Cache-Control": BROWSER_DIRECTIVE,
        "CDN-Cache-Control": CDN_DIRECTIVE,
        "Vercel-Cache-Tag": tag,
        Vary: "Origin",
      });
      res.removeHeader("Pragma");
      res.removeHeader("Expires");
      res.removeHeader("Surrogate-Control");
    }
    return json(body);
  };
  return true;
}

// --- In-process copy ---------------------------------------------------------
// Route middleware in front of the catalogue handlers. An anonymous GET (no
// Authorization, no cookie, no ?fresh) whose 200 the handler marked public
// with s-maxage is kept in memory under its URL:
//   - for s-maxage (at most API_CACHE_MAX_TTL s): served from memory, X-Cache: HIT;
//   - then for stale-while-revalidate (API_CACHE_DEFAULT_STALE s when the
//     header has none, at most API_CACHE_MAX_STALE s): served from memory at
//     once (X-Cache: STALE) while ONE background request refreshes it; a
//     failed refresh keeps the stale copy and is logged once;
//   - after that: a normal miss (X-Cache: MISS).
// Concurrent misses for one URL share a single origin request. At most
// API_CACHE_MAX_ENTRIES entries (oldest dropped first; 0 turns the cache off,
// so does the CATALOGUE_CACHE_DISABLED kill switch), none larger than
// API_CACHE_MAX_BYTES. A listing / banner / sections change
// drops the tagged entries (services/listingChanged.js).
// shortcut: per-process copy, a change purges only the server that made it; the other serves its copy for up to s-maxage + stale-while-revalidate (7 min). Share purges between servers (e.g. a MongoDB change stream) if that matters.
const memory = new Map(); // URL → { body, headers, tag, at, freshMs, staleMs }
const origin = new Map(); // URL → promise of what its running origin request kept (null: nothing)
const refreshing = new Set();
const SELF = crypto.randomBytes(16).toString("hex"); // marks this process's own refresh requests
const REPLAY = ["Content-Type", "Cache-Control", "CDN-Cache-Control", "Vercel-Cache-Tag", "Vary"];
let generation = 0; // bumped by a purge: an answer read before it is not kept
let refreshFailing = false;

function memoryCache(req, res, next) {
  const max = envNumber("API_CACHE_MAX_ENTRIES", 500);
  // a signed-in or cookie-carrying caller may get another answer; ?fresh is the site server's bypass
  if (req.method !== "GET" || !(max > 0) || disabled() || req.headers.authorization || req.headers.cookie || Object.prototype.hasOwnProperty.call(req.query, "fresh")) return next();
  const key = req.originalUrl;
  if (req.get("x-cache-self") !== SELF) {
    const entry = memory.get(key);
    const age = entry && Date.now() - entry.at;
    if (entry && age < entry.freshMs) return replay(res, entry, "HIT");
    if (entry && age < entry.freshMs + entry.staleMs) {
      refresh(req, key);
      return replay(res, entry, "STALE");
    }
    const running = origin.get(key);
    if (running) return void running.then((kept) => (kept ? replay(res, kept, "HIT") : next()));
  }
  // the origin request: a miss, or this process refreshing its stale copy
  const gen = generation;
  let settle;
  const job = new Promise((resolve) => (settle = resolve));
  const finish = (kept) => {
    if (origin.get(key) === job) origin.delete(key);
    settle(kept);
  };
  origin.set(key, job);
  res.on("close", () => finish(null));
  const send = res.send;
  res.send = function keepCopy(body) {
    if (typeof body === "string") finish(keep(key, res, body, max, gen));
    return send.call(this, body);
  };
  res.set("X-Cache", "MISS");
  return next();
}

function keep(key, res, body, max, gen) {
  const directive = String(res.get("CDN-Cache-Control") || res.get("Cache-Control") || "");
  const sMaxAge = /\bs-maxage=(\d+)/.exec(directive);
  if (res.statusCode !== 200 || gen !== generation || !sMaxAge || !/\bpublic\b/.test(directive)) return null;
  if (Buffer.byteLength(body) > envNumber("API_CACHE_MAX_BYTES", 1024 * 1024)) return null;
  const swr = /\bstale-while-revalidate=(\d+)/.exec(directive);
  const entry = {
    body,
    headers: Object.fromEntries(REPLAY.map((name) => [name, res.get(name)]).filter(([, v]) => v !== undefined)),
    tag: res.get("Vercel-Cache-Tag"),
    at: Date.now(),
    freshMs: Math.min(Number(sMaxAge[1]), envNumber("API_CACHE_MAX_TTL", 300)) * 1000,
    staleMs: Math.min(swr ? Number(swr[1]) : envNumber("API_CACHE_DEFAULT_STALE", 300), envNumber("API_CACHE_MAX_STALE", 3600)) * 1000,
  };
  memory.delete(key);
  memory.set(key, entry);
  while (memory.size > max) memory.delete(memory.keys().next().value);
  return entry;
}

function replay(res, entry, state) {
  if (res.headersSent) return;
  for (const name of ["Pragma", "Expires", "Surrogate-Control"]) res.removeHeader(name);
  res.set(entry.headers).set("X-Cache", state).status(200).send(entry.body);
}

// The background refresh asks this same server for the same URL over the
// socket address the visitor came in on, so it runs every middleware and the
// handler like any anonymous request (from loopback / the private network:
// never rate limited); the SELF mark makes it skip the copy and keep its
// answer. Never more than one per URL.
function refresh(req, key) {
  if (refreshing.has(key) || origin.has(key) || !req.socket.localPort) return;
  refreshing.add(key);
  const started = Date.now();
  let settled = false;
  const settle = (why) => {
    if (settled) return;
    settled = true;
    refreshing.delete(key);
    const now = memory.get(key);
    if (!now || now.at >= started) {
      refreshFailing = false; // refreshed (or purged meanwhile)
      return;
    }
    if (!refreshFailing) console.error(`[cache] background refresh failed (${why}); serving the stale copy`, key.split("?")[0]);
    refreshFailing = true;
  };
  const call = http.get({ host: req.socket.localAddress, port: req.socket.localPort, path: key, headers: { "x-cache-self": SELF }, timeout: 30 * 1000 }, (answer) => {
    answer.resume();
    answer.on("close", () => settle(`HTTP ${answer.statusCode}`));
  });
  call.on("timeout", () => call.destroy(new Error("timeout")));
  call.on("error", (err) => settle(err.message));
}

// tags: what services/listingChanged.js purges ("listings", "site-hero", …)
function purgeMemory(tags) {
  const drop = new Set(tags);
  generation += 1;
  for (const [key, entry] of memory) if (drop.has(entry.tag)) memory.delete(key);
}

module.exports = { catalogueCache, memoryCache, purgeMemory, CDN_DIRECTIVE, BROWSER_DIRECTIVE, TAG };
