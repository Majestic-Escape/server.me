// Place-aware search (docs/place-search.md): a place means exactly the stays
// in it — by geography first, text second — with the nearest stays (and the
// reason) only when the whole filtered place is empty; every other filter
// survives the fallback; pages are deterministic; distances come from the
// public approximate points only; hostile parameters are refused; old
// clients keep working; the whole search stays within 3 database operations.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const mongoose = require("mongoose");
const h = require("./setup");

const ListingProperty = () => require("../../models/ListingProperty");
const BookingNight = () => require("../../models/BookingNight");
const places = () => require("../../utils/places");
const placeText = () => require("../../utils/placeText");
const placeSearch = () => require("../../services/placeSearch");
const { approximateLocation } = require("../../utils/sanitizeResponse");

const PANAJI = "gn:1260607";
let HOST;
const L = {}; // title -> listing

const ops = [];
function startCounting() {
  ops.length = 0;
  mongoose.set("debug", (collection, method) => ops.push(`${collection}.${method}`));
}
function stopCounting() {
  mongoose.set("debug", false);
  return ops.slice();
}
async function raw(p) {
  const res = await fetch(`${h.baseUrl()}${p}`);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text, json };
}
const q = (params) => raw(`/properties/search-properties?${new URLSearchParams(params)}`);
const titles = (r) => r.json.data.map((c) => c.title);
const sorted = (a) => [...a].sort();

const addr = (city, district, lat, lng, state = "Goa") => ({ city, district, state, pincode: "403001", country: "India - IN", latitude: lat, longitude: lng, street: "Private street 1" });

test.before(async () => {
  await h.start();
  HOST = await h.makeUser({ role: "host", firstName: "Place", lastName: "Host" });
  const mk = async (title, address, extra = {}) => {
    L[title] = await h.makeListing(HOST, { title, address, guests: 4, beds: 2, bedrooms: 1, bathrooms: 1, amenities: ["wifi"], ...extra });
    await new Promise((r) => setTimeout(r, 3)); // distinct createdAt → deterministic newest-first
  };
  await mk("Panaji Loft", addr("Panaji", "Altinho", 15.4985, 73.829), { amenities: ["wifi", "pool"], beds: 3 });
  await mk("Caranzalem Flat", addr("Goa", "Caranzalem", 15.4665, 73.8105), { beds: 1 });
  await mk("Porvorim House", addr("Porvorim", "Alto Porvorim", 15.533, 73.818));
  await mk("Mandrem Villa", addr("Goa", "Mandrem", 15.662, 73.716));
  await mk("Arpora Apt A", addr("Arpora", "Arpora", 15.57, 73.77));
  await mk("Arpora Apt B", addr("Arpora", "Arpora", 15.5702, 73.7703), { guests: 20 });
  await mk("Bouta Waddo Villa", addr("Goa", "Bouta Waddo", 15.595, 73.765));
  await mk("Seraulim Apt", addr("Seraulim", "Colva ", 15.285, 73.94));
  await mk("Canaguinim Hotel", addr("Canaguinim", "Canaguinim", 15.11, 73.93));
  await mk("Lucknow House", addr("Lucknow", "Jankipuram", 26.91, 80.98, "Uttar Pradesh"));
  await mk("Calangute Cottage", { city: "Calangute", district: "", state: "Goa", latitude: null, longitude: null });
  await mk("Zero Point Stay", addr("Calangute", "", 0, 0)); // the classic unset pair: text only
  await mk("Inactive Vasco", addr("Vasco", "Vasco", 15.396, 73.816), { status: "inactive" });
  await mk("Draft Panaji", addr("Panaji", "Panaji", 15.4957, 73.8262), { status: "incomplete" });
  await mk("Review Panaji", addr("Panaji", "Panaji", 15.4957, 73.8262), { status: "processing" });
});
test.after(async () => h.stop());

// ---------------------------------------------------------------------------
test("strict: a place returns exactly its stays — aliases, case, spaces, typos, geography over messy text", async () => {
  for (const location of ["Panaji", "panjim", "PANJIM ", "Pangim", "Panají", "panaji, goa", "Panjim beach"]) {
    const r = await q({ location });
    assert.equal(r.status, 200, location);
    assert.equal(r.json.search.mode, "place", location);
    assert.equal(r.json.search.place.id, PANAJI, location);
    assert.equal(r.json.search.place.name, "Panaji");
    assert.equal(r.json.search.place.label, "North Goa, Goa");
    // Caranzalem (Panaji neighbourhood, same taluka, "Goa" as its city) is in;
    // Porvorim — 4 km away but across the river in Bardez — is not.
    assert.deepEqual(sorted(titles(r)), ["Caranzalem Flat", "Panaji Loft"], location);
    assert.equal(r.json.search.corrected, false, location);
  }
  const typo = await q({ location: "panjm" });
  assert.equal(typo.json.search.place.id, PANAJI);
  assert.equal(typo.json.search.corrected, true, "a corrected typo says so");
  assert.equal(typo.json.search.query, "panjm", "the typed text is echoed for 'showing results for'");

  const expect = {
    mandrem: ["Mandrem Villa"], // city "Goa", district "Mandrem"
    assagao: ["Bouta Waddo Villa"], // city "Goa", uninformative district → settlements within 1.5 km
    verla: ["Bouta Waddo Villa"], // (the nearest one, 0.6 km)
    margao: ["Seraulim Apt"], // 2 km from Margao's centre, same taluka: inside a 88k town's radius
    arpora: ["Arpora Apt A", "Arpora Apt B"],
    seraulim: ["Seraulim Apt"], // not in the gazetteer: a live place
    colva: ["Seraulim Apt"], // named by its district text
    canaguinim: ["Canaguinim Hotel"],
    calangute: ["Calangute Cottage", "Zero Point Stay"], // no / (0,0) coordinates: text still counts
    lucknow: ["Lucknow House"],
    "north goa": ["Arpora Apt A", "Arpora Apt B", "Bouta Waddo Villa", "Calangute Cottage", "Caranzalem Flat", "Mandrem Villa", "Panaji Loft", "Porvorim House", "Zero Point Stay"],
    "south goa": ["Canaguinim Hotel", "Seraulim Apt"],
    bardez: ["Arpora Apt A", "Arpora Apt B", "Bouta Waddo Villa", "Calangute Cottage", "Porvorim House", "Zero Point Stay"],
    pernem: ["Mandrem Villa"],
    "uttar pradesh": ["Lucknow House"],
  };
  for (const [location, want] of Object.entries(expect)) {
    const r = await q({ location });
    assert.equal(r.json.search.mode, "place", location);
    assert.deepEqual(sorted(titles(r)), want, location);
  }
  for (const location of ["Goa, India", "goa state"]) {
    assert.equal((await q({ location })).json.search.place.id, "st:goa", location);
  }
  // a PIN code (text mode) matches the listings with that PIN
  const pin = await q({ location: "403 001", limit: "50" });
  assert.equal(pin.json.search.mode, "text");
  assert.equal(pin.json.pagination.totalCount, 11, "every active stay with PIN 403001");
  assert.ok(!titles(pin).includes("Calangute Cottage"), "no PIN, no match");
  assert.deepEqual(titles(await q({ location: "999999" })), []);
  const goa = await q({ location: "goa", limit: "50" });
  assert.equal(goa.json.search.place.type, "state");
  assert.equal(goa.json.pagination.totalCount, 11, "every active Goa stay, nothing else");
  for (const r of [goa, await q({ location: "vasco" }), await q({})]) {
    for (const t of ["Inactive Vasco", "Draft Panaji", "Review Panaji"]) assert.ok(!titles(r).includes(t), `${t} never public`);
  }
});

// ---------------------------------------------------------------------------
test("nearby: only when the whole filtered place is empty; reason is exact; order by distance from the public points; never another filter broken", async () => {
  const vasco = await q({ location: "vasco", limit: "50" });
  assert.equal(vasco.json.search.mode, "nearby");
  assert.equal(vasco.json.search.reason, "no_inventory", "Vasco has no active stays at all");
  assert.equal(vasco.json.search.place.name, "Vasco da Gama");
  const d = vasco.json.data.map((c) => c.distanceKm);
  assert.ok(d.length >= 8 && d.every((x) => typeof x === "number" && Math.round(x * 10) / 10 === x), "numeric, 0.1 km");
  assert.deepEqual(d, [...d].sort((a, b) => a - b), "nearest first");
  assert.equal(vasco.json.search.nearestKm, d[0]);
  assert.equal(titles(vasco)[0], "Caranzalem Flat");
  for (const t of ["Lucknow House", "Calangute Cottage", "Zero Point Stay", "Inactive Vasco"]) assert.ok(!titles(vasco).includes(t), `${t}: beyond 250 km / no usable point / inactive`);
  // privacy: every distance is measured from the approximate point the card shows
  const centre = places().placeById("gn:1253367");
  for (const c of vasco.json.data) {
    const pub = places().distanceKm(centre, { lat: c.address.latitude, lng: c.address.longitude });
    assert.ok(Math.abs(pub - c.distanceKm) <= 0.06, `${c.title}: ${c.distanceKm} vs public ${pub}`);
    const exact = L[c.title].address;
    assert.ok(!(c.address.latitude === exact.latitude && c.address.longitude === exact.longitude), "exact point never leaves");
  }
  assert.ok(!vasco.text.includes("Private street"), "street never in search");

  const baga = await q({ location: "baga" });
  assert.equal(baga.json.search.mode, "nearby");
  assert.ok(titles(baga)[0].startsWith("Arpora Apt"), "Baga's nearest stays are Arpora's");

  // dates: Panaji has stays, all booked → reason "dates", Panaji's own stays excluded
  const night = new Date(Date.UTC(2027, 5, 10));
  await BookingNight().create([
    { propertyId: L["Panaji Loft"]._id, date: night, bookingId: new mongoose.Types.ObjectId(), kind: "booking", expiresAt: null },
    { propertyId: L["Caranzalem Flat"]._id, date: night, bookingId: new mongoose.Types.ObjectId(), kind: "block", expiresAt: null },
  ]);
  const booked = await q({ location: "panaji", from: "2027-06-10", to: "2027-06-11" });
  assert.equal(booked.json.search.mode, "nearby");
  assert.equal(booked.json.search.reason, "dates");
  assert.ok(!titles(booked).includes("Panaji Loft") && !titles(booked).includes("Caranzalem Flat"));
  assert.equal(titles(booked)[0], "Porvorim House");
  // older site builds sent the browser's local midnight (IST → previous UTC day): same nights
  const legacy = await q({ location: "panaji", from: "2027-06-09T18:30:00.000Z", to: "2027-06-10T18:30:00.000Z" });
  assert.deepEqual(titles(legacy), titles(booked), "IST-midnight ISO dates check the calendar nights");
  const free = await q({ location: "panaji", from: "2027-06-11", to: "2027-06-12" });
  assert.equal(free.json.search.mode, "place");
  const reversed = await q({ location: "panaji", from: "2027-06-11", to: "2027-06-10" });
  assert.equal(reversed.json.search.mode, "place", "to ≤ from: dates ignored as before");

  // filters: no Panaji stay fits 20 guests → reason "filters"; nearby keeps the filter
  const big = await q({ location: "panaji", guests: "20" });
  assert.equal(big.json.search.mode, "nearby");
  assert.equal(big.json.search.reason, "filters");
  assert.deepEqual(titles(big), ["Arpora Apt B"], "nearby results still sleep 20");
  const bigDates = await q({ location: "panaji", guests: "20", from: "2027-06-10", to: "2027-06-11", propertyType: "", minPrice: "1000", maxPrice: "20000" });
  assert.deepEqual(titles(bigDates), ["Arpora Apt B"], "dates + guests + price all survive the fallback");
  const none = await q({ location: "panaji", guests: "99" });
  assert.equal(none.json.search.mode, "nearby");
  assert.deepEqual(none.json.data, []);
  assert.equal(none.json.search.nearestKm, null);

  // a later page past the end never switches mode
  const p3 = await q({ location: "panaji", limit: "1", page: "3" });
  assert.equal(p3.json.search.mode, "place");
  assert.deepEqual(p3.json.data, []);
  assert.equal(p3.json.pagination.totalCount, 2);
});

// ---------------------------------------------------------------------------
test("pages: deterministic, complete, no duplicates — newest first in a place, distance then newest when nearby", async () => {
  for (const params of [{ location: "goa" }, { location: "vasco" }, { lat: "15.57", lng: "73.77" }, {}]) {
    const full = await q({ ...params, limit: "50" });
    const seen = [];
    for (let page = 1; page <= Math.ceil(full.json.pagination.totalCount / 3); page++) {
      const r = await q({ ...params, limit: "3", page: String(page) });
      seen.push(...titles(r));
    }
    assert.deepEqual(seen, titles(full), JSON.stringify(params));
    assert.equal(new Set(seen).size, seen.length, "no duplicates across pages");
    assert.deepEqual(titles(await q({ ...params, limit: "50" })), titles(full), "repeatable");
  }
  const goa = await q({ location: "goa", limit: "50" });
  const created = goa.json.data.map((c) => new Date(c.createdAt).getTime());
  assert.deepEqual(created, [...created].sort((a, b) => b - a), "newest first");
});

// ---------------------------------------------------------------------------
test("precedence: placeId > near-me > text; unknown ids fall back; the heading is the server's canonical place", async () => {
  const both = await q({ placeId: PANAJI, location: "vasco" });
  assert.equal(both.json.search.place.id, PANAJI, "the chosen suggestion wins over stale text");
  assert.deepEqual(sorted(titles(both)), ["Caranzalem Flat", "Panaji Loft"]);
  const withPoint = await q({ placeId: PANAJI, lat: "26.91", lng: "80.98" });
  assert.equal(withPoint.json.search.mode, "place");
  const stale = await q({ placeId: "gn:999999999", location: "panjim" });
  assert.equal(stale.json.search.place.id, PANAJI, "unknown id → the text");
  const live = await q({ placeId: "l:goa:seraulim" });
  assert.deepEqual(titles(live), ["Seraulim Apt"]);
  assert.equal(live.json.search.place.name, "Seraulim");
  const goneLive = await q({ placeId: "l:goa:no-such-village" });
  assert.equal(goneLive.json.search.mode, "text");
  assert.deepEqual(goneLive.json.data, []);
  const pointBeatsText = await q({ lat: "15.57", lng: "73.77", location: "lucknow" });
  assert.equal(pointBeatsText.json.search.mode, "near");
});

// ---------------------------------------------------------------------------
test("near me: nearest first within 250 km; coordinates re-rounded to ~1 km server-side", async () => {
  const r = await q({ lat: "15.57", lng: "73.77" });
  assert.equal(r.json.search.mode, "near");
  assert.ok(titles(r)[0].startsWith("Arpora Apt"));
  assert.ok(!titles(r).includes("Lucknow House"));
  const precise = await q({ lat: "15.56789123", lng: "73.77012345" });
  assert.deepEqual(titles(precise), titles(r), "the server never uses more than 2 decimals");
  assert.deepEqual(precise.json.data.map((c) => c.distanceKm), r.json.data.map((c) => c.distanceKm));
});

// ---------------------------------------------------------------------------
test("hostile parameters: never operators, never 500, bounded work", async () => {
  const bad = [
    "location[]=goa",
    "location[$ne]=x",
    "location=goa&location=panaji",
    "placeId[$gt]=",
    "placeId=gn:123;drop",
    "placeId=" + "g".repeat(100),
    "lat=15.5",
    "lng=73.8",
    "lat=NaN&lng=73",
    "lat=Infinity&lng=73",
    "lat=91&lng=73",
    "lat=15&lng=181",
    "lat=1e2&lng=73",
    "guests=abc",
    "guests=-1",
    "guests[$gt]=0",
    "beds=2.5",
    "minPrice=1e999",
    "maxPrice=-5",
    "from=2026-02-30&to=2026-03-02",
    "from=nope&to=2027-01-01",
    "amenities[$in]=wifi",
    "location=" + "x".repeat(201),
    "propertyType=" + "v".repeat(51),
  ];
  for (const qs of bad) {
    const r = await raw(`/properties/search-properties?${qs}`);
    assert.equal(r.status, 400, qs);
    assert.equal(r.json.code, "INVALID_SEARCH_PARAM", qs);
    assert.ok(!r.headers["cdn-cache-control"], `${qs}: a 400 is never edge-cached`);
  }
  for (const location of [".*", "^Pan", "(a+)+$", "\\", "<img src=x onerror=alert(1)>", "'; db.dropDatabase(); '", "‮goa", "‮‮", "🙂", "a".repeat(200)]) {
    const t0 = Date.now();
    const r = await q({ location });
    assert.equal(r.status, 200, location);
    assert.ok(Date.now() - t0 < 2000, "bounded");
    assert.equal(r.headers["content-type"].split(";")[0], "application/json");
    assert.equal(r.json.search.query, location.trim(), "echoed as data, never interpreted");
  }
  assert.deepEqual(titles(await q({ location: ".*" })), [], "regex text is literal");
  const clamped = await q({ page: "-5", limit: "999999" });
  assert.equal(clamped.status, 200);
  assert.ok(clamped.json.data.length <= 50);
  assert.equal((await q({ location: "null" })).json.search.mode, "all", "'null' from old clients means unset");
});

// ---------------------------------------------------------------------------
test("filters: rooms are 'at least', amenities are 'all of'; site arrays and mobile comma lists both work", async () => {
  const beds = await q({ location: "north goa", beds: "3" });
  assert.deepEqual(titles(beds), ["Panaji Loft"]);
  const bedsAll = await q({ location: "north goa", beds: "2", limit: "50" });
  assert.ok(!titles(bedsAll).includes("Caranzalem Flat") && titles(bedsAll).includes("Panaji Loft"), "≥ 2");
  const mobile = await q({ location: "north goa", amenities: "wifi,pool" });
  assert.deepEqual(titles(mobile), ["Panaji Loft"]);
  const site = await raw("/properties/search-properties?location=north%20goa&amenities%5B%5D=wifi&amenities%5B%5D=pool");
  assert.deepEqual(titles(site), ["Panaji Loft"]);
  const onlyMax = await q({ location: "goa", maxPrice: "100", limit: "50" });
  assert.equal(onlyMax.json.search.mode, "nearby", "a lone max price applies (it used to be ignored)");
});

// ---------------------------------------------------------------------------
test("countstays and the suggestion index use the same rules; the index carries no coordinates or listing ids", async () => {
  const c = await raw("/properties/countstays?city=Panjim,Margao,Mandrem,Bardez,Unknownville,Calangute,North Goa");
  assert.deepEqual(c.json.data, [
    { city: "panjim", count: 2 },
    { city: "margao", count: 1 },
    { city: "mandrem", count: 1 },
    { city: "bardez", count: 6 },
    { city: "unknownville", count: 0 },
    { city: "calangute", count: 2 },
    { city: "north goa", count: 9 },
  ]);

  startCounting();
  const idx = await raw("/places/index");
  const idxOps = stopCounting();
  assert.equal(idx.status, 200);
  assert.ok(idxOps.length <= 1, idxOps.join(", "));
  assert.equal(idx.headers["cdn-cache-control"], "public, s-maxage=300, stale-while-revalidate=120");
  assert.equal(idx.headers["vercel-cache-tag"], "listings", "purged with every listing change");
  const { version, labels, rows } = idx.json;
  assert.equal(version, 1);
  const row = (id) => rows.find((r) => r[0] === id);
  assert.deepEqual(row(PANAJI).slice(0, 6), [PANAJI, "Panaji", "c", labels.indexOf("North Goa, Goa"), "Panjim|Pangim|Ponnje", 2]);
  assert.equal(row("st:goa")[5], 11);
  assert.equal(row("l:goa:seraulim")[5], 1);
  assert.equal(row("l:goa:seraulim")[2], "l");
  assert.ok(!/\b[0-9a-f]{24}\b/.test(idx.text), "no listing ids");
  assert.ok(!/\d{1,2}\.\d{3,}/.test(idx.text), "no coordinates");
  const gz = zlib.gzipSync(idx.text).length;
  console.log(`[size] places index: ${rows.length} rows, ${(idx.text.length / 1024).toFixed(0)} KB raw, ${(gz / 1024).toFixed(1)} KB gzip`);
  assert.ok(gz < 60 * 1024, `index ${gz} bytes gzip`);

  // an address edit is reflected on the next read (no stale classification)
  await ListingProperty().updateOne({ _id: L["Mandrem Villa"]._id }, { $set: { "address.city": "Panaji", "address.district": "", "address.latitude": 15.497, "address.longitude": 73.827 } });
  assert.equal((await q({ location: "panaji" })).json.pagination.totalCount, 3);
  assert.equal((await q({ location: "mandrem" })).json.search.mode, "nearby");
  await ListingProperty().updateOne({ _id: L["Mandrem Villa"]._id }, { $set: { "address.city": "Goa", "address.district": "Mandrem", "address.latitude": 15.662, "address.longitude": 73.716 } });
});

// ---------------------------------------------------------------------------
test("countstays: a card's number is what its page lists — the stays in the place, else the nearest (≤ 250 km); the search's own number in every mode", async () => {
  // what the home cards link to: /location/<name> → search-properties?location=<name>
  const names = ["Panjim", "Mapusa", "Nashik", "Ayodhya", "Lucknow", "Margao", "Unknownville", "panjm", "Panaji Loft", "North Goa", "Goa", "Calangute", "Seraulim", "villas in goa", "403001"];
  const c = await raw(`/properties/countstays?city=${encodeURIComponent(names.join(","))}`);
  assert.equal(c.status, 200);
  assert.equal(c.json.data.length, names.length);
  for (const [i, name] of names.entries()) {
    const s = await q({ location: name });
    assert.equal(c.json.data[i].city, name.toLowerCase());
    assert.equal(c.json.data[i].count, s.json.pagination.totalCount, `${name} (${s.json.search.mode})`);
  }
  const by = Object.fromEntries(c.json.data.map((d) => [d.city, d.count]));
  // Mapusa (40k people: no radius of its own) has no stay inside; its page
  // lists the nearest Goa stays and its card used to say 0
  assert.equal((await q({ location: "Mapusa" })).json.search.mode, "nearby");
  assert.equal(by.mapusa, 9, "every Goa stay with a point (Calangute's have none)");
  assert.equal(by.ayodhya, 1, "Lucknow House, ~120 km away");
  assert.equal(by.nashik, 0, "nothing within 250 km");
  assert.equal(by.panjim, 2, "in the place: unchanged");
  assert.equal(by.unknownville, 0);
  // a name longer than the search accepts counts nothing (the search refuses it)
  const long = "x".repeat(201);
  const l = await raw(`/properties/countstays?city=Panjim,${long}`);
  assert.deepEqual(l.json.data, [{ city: "panjim", count: 2 }, { city: long, count: 0 }]);
  assert.equal((await q({ location: long })).status, 400);
  // inactive, draft and in-review listings count nowhere (Vasco only has an inactive one)
  const v = await raw("/properties/countstays?city=Vasco");
  assert.equal(v.json.data[0].count, (await q({ location: "Vasco" })).json.pagination.totalCount);
  assert.ok(!(await q({ location: "Vasco", limit: "50" })).json.data.some((d) => /Inactive|Draft|Review/.test(d.title)));
});

// ---------------------------------------------------------------------------
test("wards and area names: a shared unknown ward joins its village; a taluka-named city is the taluka", async () => {
  const S = placeSearch();
  const P = places();
  // city "Bardez" is the taluka, not GeoNames' small "Bardez" point: placed by its coordinates
  const bardezVillage = P.lookupExact("bardez").find((p) => p.t !== "taluka");
  const cls = S.classify({ _id: new mongoose.Types.ObjectId(), address: { city: "Bardez", district: "Bardez", state: "Goa", latitude: 15.64, longitude: 73.83 } });
  assert.equal(cls.talukaId, "gn:12681788", "Bardez taluka");
  assert.ok(!bardezVillage || !cls.localities.has(bardezVillage.id), "not the same-named village point");
  assert.ok(cls.localities.size > 0, "a real settlement near its point");
  // a ward shared with a listing that names its village (letters only: a
  // numbered "Sector 2" / "Phase-2" never links two stays)
  const named = await h.makeListing(HOST, { title: "Ward Named Stay", address: addr("Kochi", "Pandyadi Waddo", 9.955, 76.26, "Kerala") });
  const unnamed = await h.makeListing(HOST, { title: "Ward Unnamed Stay", address: addr("Kerala", "Pandyadi Waddo", 10.2, 76.45, "Kerala") });
  try {
    assert.deepEqual(sorted(titles(await q({ location: "kochi" }))), ["Ward Named Stay", "Ward Unnamed Stay"]);
  } finally {
    await ListingProperty().deleteMany({ _id: { $in: [named._id, unnamed._id] } });
  }
  assert.deepEqual(titles(await q({ location: "kochi" })), [], "gone with them");
});

// ---------------------------------------------------------------------------
test("names and keywords: a guest who remembers the stay but not the place; type + place; masked titles are not searchable", async () => {
  const mk = (title, propertyType, a, extra = {}) => h.makeListing(HOST, { title, propertyType, address: a, amenities: ["wifi"], ...extra });
  const dev = await mk("Dev Bhoomi Retreat - Classic Tent", "tent", addr("Dharamshala", "Dari", 32.19, 76.33, "Himachal Pradesh"), { amenities: ["wifi", "mountain_view"] });
  const casa = await mk("Casa Singh: Luxury 4BHK Villa call 9876543210", "villa", addr("Morjim", "Morjim", 15.64, 73.74), { amenities: ["pool", "wifi"] });
  const rev = await mk("Revathi Resorts - Standard Room", "hotel", addr("Narendra Nagar", "Narendra Nagar", 30.2, 78.32, "Uttarakhand"));
  const ids = [dev, casa, rev].map((x) => x._id);
  try {
    const first = async (location) => {
      const r = await q({ location, limit: "50" });
      return { mode: r.json.search.mode, place: r.json.search.place && r.json.search.place.name, type: r.json.search.propertyType, reason: r.json.search.reason, titles: titles(r) };
    };
    // the name, partly, with a typo, words run together, words from title + place
    for (const location of ["Dev Bhoomi Retreat", "dev bhoo", "devbhoomi", "dev bhomi retreat", "classic tent", "Retreat Himachal", "dev bhoomi dharamshala"]) {
      const r = await first(location);
      assert.equal(r.mode, "text", location);
      assert.equal(r.titles[0], "Dev Bhoomi Retreat - Classic Tent", location);
    }
    assert.equal((await first("casa singh")).titles[0], "Casa Singh: Luxury 4BHK Villa call •••", "found by name, shown masked");
    assert.deepEqual((await first("pool villa goa")).titles, ["Casa Singh: Luxury 4BHK Villa call •••"], "type + amenity + state words");
    assert.deepEqual((await first("luxury 4bhk")).titles.length, 1);
    // type + place
    let r = await first("Tent in Dharamshala");
    assert.deepEqual([r.mode, r.place, r.type, r.titles], ["place", "Dharamshala", "tent", ["Dev Bhoomi Retreat - Classic Tent"]]);
    r = await first("Hotel in Narendra Nagar");
    assert.deepEqual([r.mode, r.place, r.type, r.titles], ["place", "Narendranagar", "hotel", ["Revathi Resorts - Standard Room"]]);
    r = await first("Villa in Morjim");
    assert.deepEqual([r.place, r.type, r.titles], ["Morjim", "villa", ["Casa Singh: Luxury 4BHK Villa call •••"]]);
    r = await first("villas in goa");
    assert.deepEqual([r.place, r.type, r.titles], ["Goa", "villa", ["Casa Singh: Luxury 4BHK Villa call •••"]], "only villas, only Goa");
    r = await first("morjim villas");
    assert.deepEqual([r.place, r.type], ["Morjim", "villa"]);
    r = await first("villas");
    assert.deepEqual([r.mode, r.type, r.titles.length], ["all", "villa", 1]);
    r = await first("villa in morjm");
    assert.deepEqual([r.place, r.type], ["Morjim", "villa"], "typo in the place");
    r = await first("hotel in panaji");
    assert.deepEqual([r.mode, r.place, r.reason], ["nearby", "Panaji", "filters"], "Panaji has stays, no hotel: nearest hotels");
    assert.ok(r.titles.every((t) => t === "Revathi Resorts - Standard Room") || r.titles.length === 0, "nearby keeps the type");
    // precedence: places first, typos in places still corrected
    assert.equal((await first("morjim")).mode, "place");
    assert.deepEqual([(await first("panjm")).place, (await first("panjm")).mode], ["Panaji", "place"]);
    // a phone number (or half) hidden in a title is not a search key
    for (const location of ["9876543210", "98765", "543210"]) assert.deepEqual((await first(location)).titles, [], location);
    // an explicit type chip wins over a type word in the text
    const chip = await q({ location: "villa in morjim", propertyType: "hotel" });
    assert.equal(chip.json.search.propertyType, null);
    assert.deepEqual(titles(chip), []);
    // dates: the name matches but the stay is booked → empty with the reason
    await BookingNight().create({ propertyId: dev._id, date: new Date(Date.UTC(2027, 7, 1)), bookingId: new mongoose.Types.ObjectId(), kind: "block", expiresAt: null });
    const booked = await q({ location: "dev bhoomi", from: "2027-08-01", to: "2027-08-02" });
    assert.deepEqual([booked.json.search.mode, booked.json.search.reason, titles(booked)], ["text", "dates", []]);

    // stay-name suggestions
    const sug = async (qs) => raw(`/places/stays?${qs}`);
    let sres = await sug("q=dev%20bhoo");
    assert.equal(sres.status, 200);
    assert.deepEqual(sres.json.stays, [{ id: String(dev._id), title: "Dev Bhoomi Retreat - Classic Tent", type: "tent", label: "Dharamshala, Himachal Pradesh" }]);
    assert.equal(sres.headers["cdn-cache-control"], "public, s-maxage=300, stale-while-revalidate=120");
    assert.equal(sres.headers["vercel-cache-tag"], "listings");
    sres = await sug("q=casa");
    assert.equal(sres.json.stays[0].title, "Casa Singh: Luxury 4BHK Villa call •••", "masked like the card");
    assert.ok(!sres.text.includes("9876543210") && !/"latitude"|"street"|hostEmail/.test(sres.text));
    assert.deepEqual((await sug("q=goa")).json.stays, [], "a place alone is not a name match");
    assert.deepEqual((await sug("q=de")).json.stays, [], "under 3 letters");
    assert.deepEqual((await sug("q=98765")).json.stays, []);
    for (const bad of ["q[]=x", "q[$ne]=x", "q=" + "x".repeat(101), ""]) assert.equal((await sug(bad)).status, 400, bad);
    startCounting();
    await sug("q=revathi");
    const sops = stopCounting();
    assert.ok(sops.length <= 2, sops.join(", "));
    startCounting();
    await sug("q=zz");
    assert.equal(stopCounting().length, 0, "short queries never reach the database");
    // inactive stays are never suggested
    await ListingProperty().updateOne({ _id: rev._id }, { $set: { status: "inactive" } });
    assert.deepEqual((await sug("q=revathi")).json.stays, []);
    assert.deepEqual(titles(await q({ location: "revathi resorts" })), []);
  } finally {
    await ListingProperty().deleteMany({ _id: { $in: ids } });
    await BookingNight().deleteMany({ propertyId: { $in: ids } });
  }
});

// ---------------------------------------------------------------------------
test("a place a title names: 'Anjuna' finds the stays that say '5 mins to Anjuna' — nearby only, with their distance; BHK / pvt spellings; 'any stay' words; a place inside other words", async () => {
  const ANJUNA = "gn:1278566";
  const mk = (title, propertyType, a) => h.makeListing(HOST, { title, propertyType, address: a, amenities: ["wifi"] });
  const shack = await mk("Anjuna Shack", "house", addr("Anjuna", "Anjuna", 15.5805, 73.7445));
  const apt1 = await mk("Luxury 1BHK| 5 mins to Baga & Anjuna |Pool & Balcony", "apartment", addr("Arpora", "Arpora", 15.5711, 73.7674));
  const apt2 = await mk("Luxury 1 BHK |5mins to Baga & Anjuna | Pool View", "apartment", addr("Arpora", "Arpora", 15.5686, 73.7665));
  const feliz = await mk("Casa Feliz — 4BHK Villa, Rooftop Pool, Near Anjuna Beach", "villa", addr("Goa", "Bouta Waddo", 15.5895, 73.7667));
  const jubi = await mk("JuBi Villa - Pvt Pool & Pet - Friendly - Assagao", "villa", addr("Assagao", "Bouta Waddo", 15.5938, 73.7783));
  const far = await mk("Anjuna Vibes Flat", "apartment", addr("Lucknow", "Jankipuram", 26.912, 80.981, "Uttar Pradesh"));
  const cabo = await mk("Cabo Sarai : Sea view Luxury cottage, 2 hrs to North Goa and Anjuna", "hotel", addr("Canaguinim", "Canaguinim", 15.1065, 73.926));
  const plush = await mk("A Plush 2 Bedroom Apartment With Wifi Facility", "apartment", addr("Seraulim", "Colva ", 15.2817, 73.9434));
  const ids = [shack, apt1, apt2, feliz, jubi, far, cabo, plush].map((x) => x._id);
  const title = (x) => x.title;
  try {
    const first = async (location) => {
      const r = await q({ location, limit: "50" });
      const s = r.json.search;
      return { mode: s.mode, place: s.place && s.place.name, type: s.propertyType, reason: s.reason, corrected: s.corrected, titles: titles(r), data: r.json.data, total: r.json.pagination.totalCount };
    };
    // the bug: "Anjuna" said "no stays in Anjuna yet" above stays titled "… Anjuna"
    const P = places();
    const anjuna = P.placeById(ANJUNA);
    for (const location of ["Anjuna", "anjuna beach", "near anjuna", "Anjuna, Goa", "places to stay near anjuna"]) {
      const r = await first(location);
      assert.deepEqual([r.mode, r.place, r.reason], ["place", "Anjuna", null], location);
      // in the place first (newest first, no distance), then the ones only their
      // title places there, nearest first, with the distance from the public point
      assert.equal(r.titles[0], "Anjuna Shack", location);
      assert.equal(r.data[0].distanceKm, undefined);
      assert.deepEqual(sorted(r.titles.slice(1)), sorted([apt1, apt2, feliz].map(title)), location);
      const kms = r.data.slice(1).map((c) => c.distanceKm);
      assert.deepEqual(kms, [...kms].sort((a, b) => a - b), "nearest first");
      for (const c of r.data.slice(1)) {
        const id = String(c._id);
        const doc = [apt1, apt2, feliz].find((x) => String(x._id) === id);
        const pub = approximateLocation(id, doc.address.latitude, doc.address.longitude);
        assert.equal(c.distanceKm, Math.round(P.distanceKm({ lat: pub.latitude, lng: pub.longitude }, anjuna) * 10) / 10, "public point only");
      }
      assert.ok(!r.titles.includes(far.title) && !r.titles.some((t) => t.startsWith("Cabo Sarai")), "a title names a FAR place: not in it");
    }
    let r = await first("Baga");
    assert.deepEqual([r.mode, r.place, sorted(r.titles)], ["place", "Baga", sorted([apt1.title, apt2.title])]);
    r = await first("villa in anjuna");
    assert.deepEqual([r.mode, r.place, r.type, r.titles], ["place", "Anjuna", "villa", [feliz.title]]);
    r = await first("apartment near anjuna");
    assert.deepEqual([r.place, r.type, sorted(r.titles)], ["Anjuna", "apartment", sorted([apt1.title, apt2.title])]);
    // an area named in a title never moves a stay across a district boundary
    assert.ok(!(await first("north goa")).titles.some((t) => t.startsWith("Cabo Sarai")));
    // the strict place is unchanged: the 1BHKs are IN Arpora, no distance shown
    r = await first("Arpora");
    assert.ok(r.titles.includes(apt1.title) && r.data.every((c) => c.distanceKm === undefined));
    // home cards and the suggestion index count what the page lists
    const c = await raw("/properties/countstays?city=Anjuna,Baga");
    assert.deepEqual(c.json.data, [{ city: "anjuna", count: 4 }, { city: "baga", count: 2 }]);
    const idx = await raw("/places/index");
    assert.equal(idx.json.rows.find((row) => row[0] === ANJUNA)[5], 4);
    // a misspelt place holding every stay the words found is the place…
    r = await first("assagaon");
    assert.deepEqual([r.mode, r.place, r.corrected], ["place", "Assagao", true]);
    assert.ok(r.titles.includes(jubi.title));
    // …but not while the words also find stays elsewhere (Lucknow's "Anjuna
    // Vibes", the cottage "2 hrs to … Anjuna")
    r = await first("anjna");
    assert.equal(r.mode, "text");
    assert.ok(r.titles.includes(far.title) && r.titles.includes(apt1.title) && r.titles.includes(cabo.title));
    await ListingProperty().updateMany({ _id: { $in: [far._id, cabo._id] } }, { $set: { status: "inactive" } });
    r = await first("anjna");
    assert.deepEqual([r.mode, r.place, r.corrected, r.total], ["place", "Anjuna", true, 4]);
    await ListingProperty().updateOne({ _id: cabo._id }, { $set: { status: "active" } });
    // BHK / bedroom spellings are one word; pvt is private
    for (const location of ["1bhk", "1 bhk", "1-BHK", "1 bedroom", "luxury 1bhk", "Luxury 1 BHK"]) {
      assert.deepEqual(sorted((await first(location)).titles), sorted([apt1.title, apt2.title]), location);
    }
    assert.ok((await first("4 bhk villa")).titles.includes(feliz.title));
    assert.ok((await first("2bhk")).titles.includes(plush.title));
    assert.ok((await first("private pool")).titles.includes(jubi.title));
    assert.ok((await first("pvt pool")).titles.includes(jubi.title));
    const sres = await raw(`/places/stays?q=${encodeURIComponent("1 bhk")}`);
    assert.deepEqual(sorted(sres.json.stays.map((s) => s.title)), sorted([apt1.title, apt2.title]), "name suggestions too");
    // words that mean "any stay": everything, or the place they surround
    for (const location of ["homestay", "stays", "home"]) {
      r = await first(location);
      assert.deepEqual([r.mode, r.type], ["all", null], location);
      assert.ok(r.total > 5, location);
    }
    r = await first("homestay in goa");
    assert.deepEqual([r.mode, r.place], ["place", "Goa"]);
    // a type no stay is listed as, but a title says: the words find it
    r = await first("cottage");
    assert.equal(r.mode, "text");
    assert.ok(r.titles.some((t) => t.startsWith("Cabo Sarai")));
    // a place among words nothing matched: the place (and type), as "results for"
    r = await first("luxury villa anjuna");
    assert.deepEqual([r.mode, r.place, r.type, r.corrected, r.titles], ["place", "Anjuna", "villa", true, [feliz.title]]);
    r = await first("cheap stay in anjuna");
    assert.deepEqual([r.mode, r.place, r.corrected, r.total], ["place", "Anjuna", true, 4]);
    // …never a guess with no stays near it, never over the legacy text match
    r = await first("mango tree villa");
    assert.deepEqual([r.mode, r.place], ["text", null]);
    r = await first("Bouta");
    assert.deepEqual([r.mode, r.place], ["text", null]);
    assert.ok(r.titles.includes(feliz.title));
    // gazetteer: beaches people search by their usual names
    const name = (s) => {
      const x = P.resolveQuery(s);
      return x && x.place ? `${x.place.n}|${x.place.s}${x.corrected ? "*" : ""}` : null;
    };
    assert.deepEqual(["Ashwem", "ashvem", "ashwem beach", "ozran", "little vagator", "mobor", "coco beach"].map(name), ["Ashwem|st:goa", "Ashwem|st:goa", "Ashwem|st:goa", "Vagator|st:goa", "Vagator|st:goa", "Mobor|st:goa", "Nerul|st:goa"]);
    // cost unchanged: still ≤ 2 operations
    startCounting();
    await q({ location: "luxury villa anjuna" });
    const ops = stopCounting();
    assert.ok(ops.length <= 2, ops.join(", "));
  } finally {
    await ListingProperty().deleteMany({ _id: { $in: ids } });
  }
});

// ---------------------------------------------------------------------------
test("names travellers use: landmarks (airports, falls, forts) are searched near, never where a stay is placed; local names and abbreviations", async () => {
  const P = places();
  const name = (s) => {
    const x = P.resolveQuery(s);
    return x && x.place ? `${x.place.n}|${x.place.s}${x.corrected ? "*" : ""}` : null;
  };
  const cases = {
    dudhsagar: "Dudhsagar Falls|st:goa",
    "dudhsagar falls": "Dudhsagar Falls|st:goa",
    "mopa airport": "Mopa Airport|st:goa",
    "goa international airport": "Dabolim Airport|st:goa",
    "dabolim airport": "Dabolim Airport|st:goa",
    mopa: "Mopa|st:goa", // the village keeps its own name
    dabolim: "Dabolim|st:goa",
    "cabo de rama": "Cabo de Rama|st:goa",
    "fort aguada": "Aguada|st:goa",
    harmal: "Arambol|st:goa",
    "titos lane": "Baga|st:goa",
    fontainhas: "Panaji|st:goa",
    mollem: "Molem|st:goa",
    "statue of unity": "Kevadiya|st:gujarat",
    kevadia: "Kevadiya|st:gujarat",
    mahakal: "Ujjain|st:madhya-pradesh",
    lko: "Lucknow|st:uttar-pradesh",
    blr: "Bengaluru|st:karnataka",
    hyd: "Hyderabad|st:telangana",
    "delhi ncr": "Delhi|undefined",
    "rann of kutch": "Kutch|st:gujarat",
    spiti: "Lahul and Spiti|st:himachal-pradesh",
    dharamkot: "McLeod Ganj|st:himachal-pradesh",
    havelock: "Havelock Island|st:andaman-and-nicobar-islands",
  };
  for (const [q, want] of Object.entries(cases)) assert.equal(name(q), want, q);
  // "Looking for another …?" offers namesakes elsewhere, never the district
  // the city itself is (Mumbai, Lucknow), still the real ones (Manali, Betul)
  const alts = (s) => P.resolveQuery(s).alternatives.map((p) => `${p.n}|${p.s}`);
  assert.deepEqual(alts("Mumbai"), []);
  assert.deepEqual(alts("Lucknow"), []);
  assert.deepEqual(alts("Manali"), ["Manali|st:tamil-nadu"]);
  assert.deepEqual(alts("Betul"), ["Betul|st:goa"]);
  // a landmark is a place to search near, never a stay's address: a stay at
  // the airport's gate with no useful address text is placed in a village
  const mopa = P.placeById("gn:12420963");
  assert.equal(mopa.lm, 1);
  assert.ok(!P.localitiesNear({ lat: mopa.lat, lng: mopa.lng }, 3).some((p) => p.lm), "no landmark in the placing grid");
  const near = P.nearestSettlement({ lat: mopa.lat, lng: mopa.lng }, { stateId: "st:goa", maxKm: 5 });
  assert.ok(near && !near.place.lm && near.place.t !== "area", JSON.stringify(near && near.place.n));
  const gate = await h.makeListing(HOST, { title: "Airport Gate Rooms", address: addr("Goa", "", mopa.lat + 0.001, mopa.lng + 0.001) });
  try {
    const r = await q({ location: "Mopa Airport", limit: "50" });
    // nothing is IN the airport, so the nearest stays, by distance, labelled so
    assert.deepEqual([r.json.search.mode, r.json.search.place.name, r.json.search.reason], ["nearby", "Mopa Airport", "no_inventory"]);
    assert.equal(titles(r)[0], "Airport Gate Rooms");
    assert.ok(typeof r.json.data[0].distanceKm === "number" && r.json.data[0].distanceKm < 1);
    const idx = await raw("/places/index");
    const row = idx.json.rows.find((x) => x[0] === "gn:12420963");
    assert.deepEqual([row[1], row[2], row[5]], ["Mopa Airport", "a", 0], "suggested by name, holds no stays");
    // an empty result says what blocked it: nothing in the place, but stays
    // nearby that a filter hides is "filters", not "no stays yet"
    const reason = async (params) => {
      const x = await q({ limit: "50", ...params });
      return [x.json.search.mode, x.json.search.reason, x.json.pagination.totalCount];
    };
    assert.deepEqual(await reason({ location: "Vasco" }), ["nearby", "no_inventory", (await q({ location: "Vasco", limit: "50" })).json.pagination.totalCount], "stays nearby: unchanged");
    assert.deepEqual(await reason({ location: "Vasco", minPrice: "99999999" }), ["nearby", "filters", 0]);
    assert.deepEqual(await reason({ lat: "15.50", lng: "73.83", minPrice: "99999999" }), ["near", "filters", 0]);
    assert.deepEqual(await reason({ lat: "15.50", lng: "73.83" }).then((r) => [r[0], r[1]]), ["near", null]);
    assert.deepEqual(await reason({ location: "Kerala", minPrice: "99999999" }), ["nearby", "no_inventory", 0], "nothing anywhere near: stays honest");
    assert.deepEqual(await reason({ location: "treehouse in Vasco" }), ["nearby", "no_inventory", 0], "a type nobody lists, named in the text: no stays of it yet");
    assert.deepEqual(await reason({ location: "Vasco", propertyType: "treehouse" }), ["nearby", "filters", 0], "the type chip is a filter");
  } finally {
    await ListingProperty().deleteMany({ _id: gate._id });
  }
});

// ---------------------------------------------------------------------------
test("Hindi script, everyday words, short names: Devanagari reads as the places and stay types it names; 'best villa' is never West Delhi", async () => {
  const { latinizeIndic, hasDevanagari } = require("../../utils/indicText");
  // the mapping: names, types, connecting words, spelling variants
  const map = {
    "गोवा": "goa",
    "गोवा में विला": "goa in villa",
    "अंजुना के पास विला": "anjuna near villa",
    "उत्तर गोवा": "north goa",
    "उत्तर प्रदेश": "uttar pradesh",
    "नई दिल्ली": "new delhi",
    "मुंबई": "mumbai",
    "मुम्बई": "mumbai", // spelling variant
    "चंडीगढ़": "chandigarh", // nukta
    "ऊटी": "ooty", // long / short vowel
    "goa में villa": "goa in villa", // mixed script
    "गोवा, बीच!": "goa beach", // punctuation
    "गोवा कोई अनजान": "goa", // an unknown word is dropped when something maps
    "कोई अनजान जगह": "कोई अनजान जगह", // nothing maps: untouched
    "goa villa": "goa villa", // no Devanagari: untouched, same string
    "": "",
  };
  for (const [input, want] of Object.entries(map)) assert.equal(latinizeIndic(input), want, input);
  assert.equal(hasDevanagari("goa"), false);
  assert.equal(latinizeIndic(null), null);
  // bounded work on hostile input
  const t0 = process.hrtime.bigint();
  latinizeIndic("गोवा ".repeat(40));
  latinizeIndic("क".repeat(200));
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 50, "bounded");

  // through the API: the same places as the Latin spelling, nothing else changes
  const villa = await h.makeListing(HOST, { title: "Hindi Search Villa", propertyType: "villa", address: addr("Assagao", "Assagao", 15.594, 73.778), amenities: ["wifi"] });
  try {
  const first = async (location) => {
    const r = await q({ location, limit: "50" });
    return { mode: r.json.search.mode, place: r.json.search.place && r.json.search.place.name, type: r.json.search.propertyType, query: r.json.search.query, titles: titles(r), total: r.json.pagination.totalCount };
  };
  const latin = await first("Panaji");
  const hindi = await first("पणजी");
  assert.deepEqual([hindi.mode, hindi.place, sorted(hindi.titles)], ["place", "Panaji", sorted(latin.titles)]);
  assert.equal(hindi.query, "पणजी", "the page echoes what was typed");
  assert.deepEqual((await first("पंजिम")).place, "Panaji");
  assert.deepEqual((await first("गोवा")).place, "Goa");
  assert.deepEqual((await first("उत्तर गोवा")).place, "North Goa");
  let r = await first("गोवा में विला");
  assert.deepEqual([r.mode, r.place, r.type], ["place", "Goa", "villa"]);
  r = await first("goa में villa");
  assert.deepEqual([r.mode, r.place, r.type], ["place", "Goa", "villa"]);
  r = await first("कोई अनजान जगह");
  assert.deepEqual([r.mode, r.total], ["text", 0], "unknown Hindi: honest empty result");

  // everyday words are never typo-corrected into a place…
  const P = places();
  assert.equal(P.resolveQuery("best"), null);
  assert.equal(P.resolveQuery("budget"), null);
  assert.deepEqual(P.suggestFor("luxury"), []);
  assert.equal(P.resolveQuery("west").place.n, "West Delhi", "…but an exact name still resolves");
  r = await first("best villa");
  assert.deepEqual([r.mode, r.place, r.type], ["all", null, "villa"], "stays of the named type, not West Delhi");
  for (const location of ["best", "romantic getaway", "budget", "cheap stay", "top"]) {
    r = await first(location);
    assert.deepEqual([r.mode, r.place], ["all", null], location);
    assert.ok(r.total > 0, location);
  }
  // …only when nothing else matched: a place, a name or a keyword still wins
  assert.equal((await first("best villa in goa")).place, "Goa");
  assert.equal((await first("Panaji Loft")).mode, "text");
  for (const location of ["!!!", ".*", "xyzzy", "best xyzzy", "2 guests"]) assert.equal((await first(location)).mode, "text", `${location}: junk is still an honest empty result`);

  // short names people use
  assert.equal(P.resolveQuery("kodai").place.n, "Kodaikanal");
  assert.equal(P.resolveQuery("kodai kanal").place.n, "Kodaikanal");
  } finally {
    await ListingProperty().deleteMany({ _id: villa._id });
  }
});

// ---------------------------------------------------------------------------
test("cost: ≤ 5 ops in every mode (with dates), ≤ 2 without; the edge caches date-less searches only", async () => {
  const cases = [
    // with dates: ledger || listings, then live imports || connected-calendar trust (checkout's rules), then cards: 3 round trips
    [{ location: "panaji", from: "2027-06-10", to: "2027-06-11" }, 5],
    [{ location: "vasco", from: "2027-06-10", to: "2027-06-11", guests: "20" }, 5],
    [{ lat: "15.57", lng: "73.77", from: "2027-06-10", to: "2027-06-11" }, 5],
    [{ location: "Ledgerville", from: "2027-06-10", to: "2027-06-11" }, 5],
    [{ location: "panaji" }, 2],
    [{ location: "vasco" }, 2],
    [{ placeId: PANAJI, limit: "1", page: "9" }, 1],
  ];
  for (const [params, max] of cases) {
    startCounting();
    const r = await q(params);
    const got = stopCounting();
    assert.equal(r.status, 200);
    assert.ok(got.length <= max, `${JSON.stringify(params)}: ${got.join(", ")}`);
  }
  const cached = await q({ location: "vasco" });
  assert.equal(cached.headers["cdn-cache-control"], "public, s-maxage=300, stale-while-revalidate=120");
  const dated = await q({ location: "vasco", from: "2027-06-10", to: "2027-06-11" });
  assert.equal(dated.headers["cdn-cache-control"], undefined);
});

// ---------------------------------------------------------------------------
test("resolver: exact, qualified, generic words, typos only when unambiguous; normalisation pinned for the site", () => {
  const P = places();
  const name = (s, opts) => {
    const r = P.resolveQuery(s, opts);
    return r && r.place ? `${r.place.n}|${r.place.t}${r.corrected ? "*" : ""}` : r && r.suggestions ? "?" : null;
  };
  const cases = {
    goa: "Goa|state",
    "north goa": "North Goa|district",
    bardez: "Bardez|taluka",
    canacona: "Canacona|taluka",
    "old goa": "Old Goa|village",
    "vasco da gama": "Vasco da Gama|city",
    vascodagama: "Vasco da Gama|city",
    madgaon: "Margao|town",
    "margão": "Margao|town",
    "colva, goa": "Colva|town",
    "colva goa": "Colva|town",
    "candolim beach": "Candolim|town",
    "near baga": "Baga|village",
    bombay: "Mumbai|city",
    coorg: "Kodagu|district",
    manali: "Manali|town",
    "narendra nagar": "Narendranagar|village",
    vasko: "Vasco da Gama|city*",
    goaa: "Goa|state*",
    calangut: "Calangute|town*",
    pan: null,
    xyz: null,
    "e.g.": null,
    "": null,
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(name(input), want, input);
  assert.equal(P.parentLabel(P.resolveQuery("manali").place), "Kulu, Himachal Pradesh", "the curated destination, not the Chennai suburb");
  assert.ok(P.resolveQuery("aurangabad").alternatives.length >= 1, "namesakes offered");

  const fixture = path.join(__dirname, "fixtures", "place-normalize-vectors.json");
  // line endings normalised: git may check the file out with CRLF on Windows
  const sha = crypto.createHash("sha256").update(fs.readFileSync(fixture, "utf8").replace(/\r\n/g, "\n")).digest("hex");
  // Pinned: the customer site asserts the same file (user.website
  // src/lib/places/__fixtures__). Change both or neither.
  assert.equal(sha, "e1bc35da8ac20d7f4c5604a0bd5707e7f452a44df48907c0ced8ea52cbd9c7d2");
  for (const v of JSON.parse(fs.readFileSync(fixture, "utf8")).vectors) {
    assert.equal(placeText().normalizePlaceText(v.input), v.normalized, JSON.stringify(v.input));
    assert.equal(placeText().compactKey(v.normalized), v.compact);
  }
});

// ---------------------------------------------------------------------------
test("performance: resolution p95, classification and planning at 3,000 listings", () => {
  const P = places();
  P.placeById("warm");
  const queries = ["panjim", "panjm", "vasko", "calangut", "north goa", "colva goa", "candolim beach", "mumbai", "xyzzy", "manali", "kodaikanal", "dharamsala", "Ledgerville"];
  const times = [];
  for (let i = 0; i < 20; i++) {
    for (const s of queries) {
      const t = process.hrtime.bigint();
      P.resolveQuery(s);
      times.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length * 0.5)];
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(`[perf] resolveQuery p50 ${p50.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
  assert.ok(p95 < 10, `p95 ${p95}`);

  const S = placeSearch();
  S._resetMemo();
  const docs = Array.from({ length: 3000 }, (_, i) => ({
    _id: new mongoose.Types.ObjectId(),
    createdAt: new Date(Date.now() - i * 1000),
    address: { city: ["Panaji", "Goa", "Arpora", "Seraulim", "Lucknow"][i % 5], district: ["Mandrem", "", "Colva"][i % 3], state: i % 5 === 4 ? "Uttar Pradesh" : "Goa", latitude: 15 + (i % 100) / 100, longitude: 73.7 + (i % 50) / 100 },
  }));
  let t = Date.now();
  const inv = docs.map(S.classify);
  const classifyMs = Date.now() - t;
  t = Date.now();
  const live = S.livePlaces(inv);
  const counts = S.countPlaces(inv, live);
  const openIds = new Set(inv.map((c) => c.id));
  const scope = S.resolveScope({ location: "vasco" }, { live, stays: (id) => counts.get(id) || 0, inv });
  const planned = S.plan(scope, { inv, openIds, booked: new Set() });
  const planMs = Date.now() - t;
  // countstays: the nine home cards, each through the same scope + plan
  t = Date.now();
  const cards = ["Panjim", "Ujjain", "Nashik", "Mapusa", "Margao", "Lucknow", "Varanasi", "Ayodhya", "Kutch"];
  const cardRows = cards.map((location) => S.plan(S.resolveScope({ location }, { live, stays: (id) => counts.get(id) || 0, inv }), { inv, openIds, booked: new Set() }).rows.length);
  const cardsMs = Date.now() - t;
  t = Date.now();
  inv.length = 0;
  docs.map(S.classify); // memoised
  const warmMs = Date.now() - t;
  console.log(`[perf] 3000 listings: classify ${classifyMs} ms cold / ${warmMs} ms warm, counts+resolve+plan ${planMs} ms, ${planned.rows.length} rows; 9 home cards ${cardsMs} ms (${cardRows.join("/")})`);
  assert.ok(classifyMs < 1500 && warmMs < 300 && planMs < 1500 && cardsMs < 1500);
});
