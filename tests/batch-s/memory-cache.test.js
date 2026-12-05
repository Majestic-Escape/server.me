// The in-process catalogue cache (utils/httpCache.js memoryCache): what
// Vercel's edge gave the public catalogue reads before the API moved to our
// own servers. HIT / STALE (stale-while-revalidate with one background
// refresh) / MISS, concurrent misses coalesced, bounded, dropped on a listing
// change, and never for signed-in, cookie-carrying, ?fresh or non-200 reads.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const h = require("./setup");

const ListingProperty = () => require("../../models/ListingProperty");
let HOST;

async function call(p, { token, headers = {} } = {}) {
  const res = await fetch(`${h.baseUrl()}${p}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), json, text };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function captureErrors() {
  const lines = [];
  const original = console.error;
  console.error = (...args) => {
    lines.push(args.map((a) => (a && a.message) || String(a)).join(" "));
    original(...args);
  };
  return { lines, restore: () => (console.error = original) };
}

// Listing reads per request, like tests/batch-s/catalogue.test.js.
const ops = [];
function startCounting() {
  ops.length = 0;
  mongoose.set("debug", (collection, method) => ops.push(`${collection}.${method}`));
}
function stopCounting() {
  mongoose.set("debug", false);
  return ops.filter((o) => o.startsWith("listingproperties."));
}

// Slow or failing listing reads, to watch the cache from outside.
const realExec = mongoose.Query.prototype.exec;
let listingReads = null; // null | { delay } | { fail: true }
mongoose.Query.prototype.exec = async function patchedExec(...args) {
  if (listingReads && this.model && this.model.modelName === "ListingProperty") {
    if (listingReads.fail) throw new Error("test: listing reads are down");
    await h.sleep(listingReads.delay);
  }
  return realExec.apply(this, args);
};

test.before(async () => {
  await h.start();
  process.env.API_CACHE_MAX_ENTRIES = "500"; // the other suites run with it off (tests/batch-s/setup.js)
  HOST = await h.makeUser({ role: "host", email: "cache-host@example.test" });
  await h.makeListing(HOST, { title: "Cache Villa A", address: { city: "Panaji", state: "Goa" } });
});
test.after(async () => {
  mongoose.Query.prototype.exec = realExec;
  await h.stop();
});

test("the second anonymous read is a HIT with no database work; signed-in, cookie and non-200 reads are never kept; a listing change drops the copy", async () => {
  const url = "/properties/front/dynamic?limit=3&t=hit";
  startCounting();
  const first = await call(url);
  const firstOps = stopCounting();
  assert.equal(first.status, 200);
  assert.equal(first.headers["x-cache"], "MISS");
  assert.ok(firstOps.length > 0);
  startCounting();
  const second = await call(url);
  assert.deepEqual(stopCounting(), [], "a HIT never reaches MongoDB");
  assert.equal(second.headers["x-cache"], "HIT");
  assert.equal(second.text, first.text);
  for (const k of ["content-type", "cache-control", "cdn-cache-control", "vercel-cache-tag"]) assert.equal(second.headers[k], first.headers[k], k);
  assert.equal(second.headers.pragma, undefined);

  // the catalogue kill switch turns the copy off too
  await withEnv({ CATALOGUE_CACHE_DISABLED: "1" }, async () => {
    startCounting();
    const off = await call(url);
    assert.ok(stopCounting().length > 0, "kill switch: origin read");
    assert.equal(off.headers["x-cache"], undefined);
  });

  // signed in: always the origin, never stored
  const guest = await h.makeUser({ email: "cache-guest@example.test" });
  const authed = "/properties/front/dynamic?limit=3&t=auth";
  for (let i = 0; i < 2; i++) {
    startCounting();
    const r = await call(authed, { token: h.userToken(guest) });
    assert.ok(stopCounting().length > 0, "signed-in read goes to MongoDB");
    assert.equal(r.status, 200);
    assert.equal(r.headers["x-cache"], undefined);
  }
  assert.equal((await call(authed)).headers["x-cache"], "MISS", "the signed-in answers were not kept");
  const cookie = "/properties/front/dynamic?limit=3&t=cookie";
  for (let i = 0; i < 2; i++) assert.equal((await call(cookie, { headers: { cookie: "session=abc" } })).headers["x-cache"], undefined);
  assert.equal((await call(cookie)).headers["x-cache"], "MISS");

  // a 400 is never kept
  assert.equal((await call("/properties/countstays")).status, 400);
  assert.notEqual((await call("/properties/countstays")).headers["x-cache"], "HIT");

  // a public listing change drops this server's copy
  await require("../../services/listingChanged").notifyListingChanged([HOST._id], "test");
  assert.equal((await call(url)).headers["x-cache"], "MISS");
  assert.equal((await call(url)).headers["x-cache"], "HIT");
});

test("places, search, counts, related stays and the site banner / sections are kept; date searches and ?fresh never", async () => {
  const L = await ListingProperty().findOne({ title: "Cache Villa A" }).lean();
  for (const url of ["/places/index", "/places/stays?q=cache", "/properties/search-properties?location=Panaji", "/properties/countstays?city=Panaji", "/properties/?limit=5", "/properties/dynamic?limit=5", `/properties/${L._id}/related`, "/site/hero", "/site/sections"]) {
    const a = await call(url);
    assert.equal(a.status, 200, `${url}: ${a.text.slice(0, 200)}`);
    const b = await call(url);
    assert.equal(b.headers["x-cache"], "HIT", url);
    assert.equal(b.text, a.text, url);
  }
  const dated = "/properties/search-properties?location=Panaji&from=2027-05-01&to=2027-05-03";
  await call(dated);
  assert.notEqual((await call(dated)).headers["x-cache"], "HIT", "date searches stay uncached");
  for (let i = 0; i < 2; i++) {
    const fresh = await call("/properties/front/dynamic?fresh=1", { headers: { "x-catalogue-fresh": "test-fresh-secret" } });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers["x-cache"], undefined);
  }
});

test("concurrent misses for one URL share a single database read", async () => {
  startCounting();
  const one = await call("/properties/front/dynamic?limit=4&t=coalesce-baseline");
  const perRead = stopCounting().length;
  assert.equal(one.status, 200);
  listingReads = { delay: 300 };
  try {
    startCounting();
    const all = await Promise.all(Array.from({ length: 10 }, () => call("/properties/front/dynamic?limit=4&t=coalesce")));
    assert.equal(stopCounting().length, perRead, "one origin read for ten requests");
    assert.ok(all.every((r) => r.status === 200 && r.text === all[0].text));
    assert.deepEqual(all.map((r) => r.headers["x-cache"]).sort(), ["HIT", "HIT", "HIT", "HIT", "HIT", "HIT", "HIT", "HIT", "HIT", "MISS"]);
  } finally {
    listingReads = null;
  }
});

test("bounded by entries and body size; entries expire", async () => {
  await withEnv({ API_CACHE_MAX_ENTRIES: "2" }, async () => {
    for (const t of ["e1", "e2", "e3"]) assert.equal((await call(`/properties/front/dynamic?limit=1&t=${t}`)).headers["x-cache"], "MISS");
    assert.equal((await call("/properties/front/dynamic?limit=1&t=e3")).headers["x-cache"], "HIT");
    assert.equal((await call("/properties/front/dynamic?limit=1&t=e1")).headers["x-cache"], "MISS", "the oldest entry was evicted");
  });
  await withEnv({ API_CACHE_MAX_BYTES: "100" }, async () => {
    await call("/properties/front/dynamic?limit=2&t=big");
    assert.equal((await call("/properties/front/dynamic?limit=2&t=big")).headers["x-cache"], "MISS", "bodies over the size cap are not kept");
  });
  await withEnv({ API_CACHE_MAX_TTL: "1", API_CACHE_MAX_STALE: "0" }, async () => {
    const url = "/properties/front/dynamic?limit=2&t=expiry";
    assert.equal((await call(url)).headers["x-cache"], "MISS");
    assert.equal((await call(url)).headers["x-cache"], "HIT");
    await h.sleep(1100);
    assert.equal((await call(url)).headers["x-cache"], "MISS", "expired");
  });
});

test("stale-while-revalidate: the stale copy is answered at once, many stale hits start one refresh, the refreshed copy is served next", async () => {
  await withEnv({ API_CACHE_MAX_TTL: "1", API_CACHE_MAX_STALE: "5" }, async () => {
    const url = "/properties/front/dynamic?limit=20&t=swr";
    startCounting();
    const first = await call(url);
    const perRead = stopCounting().length;
    assert.equal(first.headers["x-cache"], "MISS");
    await h.sleep(1100);
    await h.makeListing(HOST, { title: "Cache Villa SWR" });

    listingReads = { delay: 1000 };
    startCounting();
    const t0 = Date.now();
    const stale = await Promise.all(Array.from({ length: 20 }, () => call(url)));
    const took = Date.now() - t0;
    assert.ok(took < 800, `stale answers took ${took} ms; the refresh needs 1000`);
    assert.ok(stale.every((r) => r.headers["x-cache"] === "STALE" && r.text === first.text));
    let fresh;
    for (let i = 0; i < 50 && !(fresh && fresh.headers["x-cache"] === "HIT"); i++) {
      await h.sleep(100);
      fresh = await call(url);
    }
    listingReads = null;
    assert.equal(stopCounting().length, perRead, "exactly one refresh for twenty stale hits");
    assert.equal(fresh.headers["x-cache"], "HIT");
    assert.ok(fresh.text.includes("Cache Villa SWR"), "the refreshed copy");
  }).finally(() => (listingReads = null));
});

test("stale-while-revalidate: a failed refresh keeps the stale copy (logged once) until the window ends", async () => {
  await withEnv({ API_CACHE_MAX_TTL: "1", API_CACHE_MAX_STALE: "2" }, async () => {
    const url = "/properties/front/dynamic?limit=20&t=swr-fail";
    const first = await call(url);
    const stored = Date.now();
    await h.sleep(1100);
    await h.makeListing(HOST, { title: "Cache Villa After Outage" });
    listingReads = { fail: true };
    const c = captureErrors();
    try {
      for (let i = 0; i < 4; i++) {
        const r = await call(url);
        assert.equal(r.headers["x-cache"], "STALE", `stale answer ${i + 1}`);
        assert.equal(r.text, first.text);
        await h.sleep(200); // each refresh fails before the next stale hit starts another
      }
    } finally {
      c.restore();
      listingReads = null;
    }
    assert.equal(c.lines.filter((l) => l.includes("[cache]")).length, 1, c.lines.join("\n"));
    await h.sleep(Math.max(0, stored + 3200 - Date.now()));
    const after = await call(url);
    assert.equal(after.headers["x-cache"], "MISS", "the stale window is over");
    assert.ok(after.text.includes("Cache Villa After Outage"));
  }).finally(() => (listingReads = null));
});
