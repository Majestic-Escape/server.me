// Host calendar blocks (owner rules 2026-11-30): opening a night opens exactly
// that night, whatever block it belongs to; the guest picker
// (/booking/check-dates), the host calendar (/booking/blocked-dates) and dated
// search (the night ledger) always agree.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./setup");

const Booking = () => require("../../models/Booking");
const BookingNight = () => require("../../models/BookingNight");

let G, GT, HOST, HT, OTHER_T;
test.before(async () => {
  await h.start();
  G = await h.makeUser();
  GT = h.userToken(G);
  HOST = await h.makeUser({ role: "host" });
  HT = h.userToken(HOST);
  OTHER_T = h.userToken(await h.makeUser({ role: "host" }));
});
test.after(async () => h.stop());

const ADDRESS = { street: "1 Lane", city: "Anjuna", state: "Goa", district: "North Goa", pincode: "403509", latitude: 15.58, longitude: 73.74 };
const listing = () => h.makeListing(HOST, { address: ADDRESS });
const plus = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
// what the old host calendar sent (IST trick) and what the fixed one sends (day keys)
const istBlock = (L, d, e = d) => h.api("POST", "/booking/", { token: HT, body: { action: "host", propertyId: String(L._id), checkIn: `${d}T18:30:00.000Z`, checkOut: `${plus(e, 1)}T18:30:00.000Z`, adults: 1, children: 0, infants: 0 } });
const dayBlock = (L, d, e = d) => h.api("POST", "/booking/", { token: HT, body: { action: "host", propertyId: String(L._id), checkIn: `${d}T00:00:00.000Z`, checkOut: `${plus(e, 1)}T00:00:00.000Z`, adults: 1, children: 0, infants: 0 } });
const unblock = (L, d, token = HT) => h.api("POST", `/booking/unblock-dates/${L._id}`, { token, body: { selectedDate: d } });

// The three views of availability, as sorted day keys.
async function views(L, from, to) {
  const picker = (await h.api("GET", `/booking/check-dates/${L._id}`)).body.data.filter((d) => d >= from && d <= to).sort();
  const cal = (await h.api("GET", `/booking/blocked-dates/${L._id}`, { token: HT })).body;
  const host = [...cal.data, ...cal.blocked].filter((d) => d >= from && d <= to).sort();
  const ledger = (await BookingNight().find({ propertyId: L._id }).lean()).map((r) => r.date.toISOString().slice(0, 10)).filter((d) => d >= from && d <= to).sort();
  return { picker, host, ledger };
}
async function agree(L, from, to, expected) {
  const v = await views(L, from, to);
  assert.deepEqual(v.picker, expected, "guest picker");
  assert.deepEqual(v.host, expected, "host calendar");
  assert.deepEqual(v.ledger, expected, "dated search (ledger)");
  for (const d of [from, plus(from, 1), plus(from, 2), plus(from, 3), plus(from, 4)]) {
    if (d > to) break;
    const s = (await h.api("GET", `/properties/search-properties?from=${d}&to=${plus(d, 1)}&limit=100`)).body.data || [];
    assert.equal(s.some((x) => String(x._id) === String(L._id)), !expected.includes(d), `dated search ${d}`);
  }
}

test("opening the middle night of a 3-night block opens only that night (old and new calendar instants)", async () => {
  for (const make of [istBlock, dayBlock]) {
    const L = await listing();
    const D = h.day(30);
    assert.equal((await make(L, D, plus(D, 2))).status, 201);
    await agree(L, D, plus(D, 3), [D, plus(D, 1), plus(D, 2)]);
    const r = await unblock(L, plus(D, 1));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await agree(L, D, plus(D, 3), [D, plus(D, 2)]);
    // and the two halves can be opened on their own later
    assert.equal((await unblock(L, plus(D, 2))).status, 200);
    await agree(L, D, plus(D, 3), [D]);
    assert.equal((await unblock(L, D)).status, 200);
    await agree(L, D, plus(D, 3), []);
  }
});

test("adjacent one-night blocks: opening the second never opens the first", async () => {
  for (const make of [istBlock, dayBlock]) {
    const L = await listing();
    const D = h.day(40);
    assert.equal((await make(L, D)).status, 201);
    assert.equal((await make(L, plus(D, 1))).status, 201);
    assert.equal((await unblock(L, plus(D, 1))).status, 200);
    await agree(L, D, plus(D, 2), [D]);
  }
});

test("first and last night of a block", async () => {
  const L = await listing();
  const D = h.day(50);
  assert.equal((await dayBlock(L, D, plus(D, 3))).status, 201);
  assert.equal((await unblock(L, D)).status, 200);
  await agree(L, D, plus(D, 4), [plus(D, 1), plus(D, 2), plus(D, 3)]);
  assert.equal((await unblock(L, plus(D, 3))).status, 200);
  await agree(L, D, plus(D, 4), [plus(D, 1), plus(D, 2)]);
});

test("a night that is not the host's block cannot be opened from the calendar", async () => {
  const L = await listing();
  const D = h.day(60);
  // free night
  let r = await unblock(L, D);
  assert.equal(r.status, 404);
  // a guest's booking (unpaid hold) on that night
  assert.equal((await h.api("POST", "/booking/", { token: GT, body: h.bookingBody(L, { checkIn: D, checkOut: plus(D, 1) }) })).status, 201);
  r = await unblock(L, D);
  assert.equal(r.status, 404);
  assert.equal(r.body.code, "NOT_A_BLOCK");
  // someone else's listing
  assert.equal((await dayBlock(L, plus(D, 2))).status, 201);
  assert.equal((await unblock(L, plus(D, 2), OTHER_T)).status, 403);
  assert.equal((await h.api("POST", `/booking/unblock-dates/${L._id}`, { token: HT, body: { selectedDate: "2026-02-31" } })).status, 400);
});

test("opening a night is retry-safe: a split interrupted before the night was released finishes on the next tap", async () => {
  const L = await listing();
  const D = h.day(70);
  assert.equal((await dayBlock(L, D, plus(D, 2))).status, 201);
  const inventory = require("../../services/inventory");
  const original = inventory.releaseNights;
  inventory.releaseNights = async () => {
    throw new Error("simulated crash");
  };
  try {
    const r = await unblock(L, plus(D, 1));
    assert.equal(r.status, 500);
  } finally {
    inventory.releaseNights = original;
  }
  // still consistent: the tapped night is blocked in every view
  await agree(L, D, plus(D, 3), [D, plus(D, 1), plus(D, 2)]);
  assert.equal((await unblock(L, plus(D, 1))).status, 200);
  await agree(L, D, plus(D, 3), [D, plus(D, 2)]);
  const live = await Booking().find({ propertyId: L._id, action: "host", status: { $nin: ["cancelled", "rejected"] } }).lean();
  assert.equal(live.length, 2, "two blocks, no orphan copies");
});
