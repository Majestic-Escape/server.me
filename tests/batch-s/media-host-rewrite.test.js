// scripts/media-host-rewrite.js — stored photo links move from our Space's hosts to the R2 media host (2026-12).
// Dry run writes nothing; --apply rewrites exactly our bucket's links (order kept, other buckets and foreign
// hosts untouched, collections outside the list untouched) and records an undo file first; a second run finds
// nothing; --undo restores every field except one edited in the meantime.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const ENV = { DO_SPACES_BUCKET: "majestic-escape-host-properties", REGION: "blr1", MEDIA_BASE_URL: "https://media.majesticescape.in/" };
const origin = (k) => `https://majestic-escape-host-properties.blr1.digitaloceanspaces.com/${k}`;
const cdn = (k) => `https://MAJESTIC-ESCAPE-HOST-PROPERTIES.blr1.cdn.digitaloceanspaces.com/${k}`;
const media = (k) => `https://media.majesticescape.in/${k}`;
const other = (k) => `https://majesticescape.blr1.cdn.digitaloceanspaces.com/${k}`;

let mongod, uri, db, conn;
const L = new mongoose.Types.ObjectId();
const U = new mongoose.Types.ObjectId();
const M = new mongoose.Types.ObjectId();
const B = new mongoose.Types.ObjectId();
const quiet = () => {};
const rewrite = () => require("../../scripts/media-host-rewrite");

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  uri = mongod.getUri("media_rewrite_test");
  conn = await mongoose.createConnection(uri).asPromise();
  db = conn.db;
  await db.collection("listingproperties").insertOne({ _id: L, photos: [origin("a.jpg"), cdn("b c.jpg"), "https://images.unsplash.com/x.jpg", media("d.jpg"), other("e.jpg")], title: "Villa" });
  await db.collection("users").insertOne({ _id: U, profilePicture: origin("profiles/u/p.jpg"), name: "Host" });
  await db.collection("sitesettings").insertOne({ _id: "home_hero", desktop: { url: origin("site/hero/desktop/h.jpg"), width: 2805 }, mobile: { url: media("site/hero/mobile/h.jpg") }, draft: { desktop: { url: cdn("site/hero/desktop/d.jpg") } } });
  await db.collection("ai_chat_messages").insertOne({ _id: M, properties: [{ id: "x", photos: [cdn("listings/x/1.jpg"), other("f.jpg")] }] });
  await db.collection("bookings").insertOne({ _id: B, propertyImage: origin("a.jpg") });
});
test.after(async () => {
  await conn.close();
  await mongod.stop();
});

test("dry run counts our links, notes other buckets, writes nothing", async () => {
  const s = await rewrite().run({ uri, env: ENV }, quiet);
  assert.equal(s.changedLinks, 6); // a, b c, profile, hero desktop, hero draft desktop, card photo
  assert.equal(s.otherBucketLinks, 2);
  assert.equal(s.changedDocs, 4);
  assert.equal((await db.collection("users").findOne({ _id: U })).profilePicture, origin("profiles/u/p.jpg"));
});

test("--apply rewrites exactly our links, keeps order and everything else, records undo first", async () => {
  const undoFile = path.join(os.tmpdir(), `media-undo-${Date.now()}.jsonl`);
  const s = await rewrite().run({ uri, env: ENV, apply: true, undoFile }, quiet);
  assert.equal(s.skippedChanged, 0);
  assert.deepEqual((await db.collection("listingproperties").findOne({ _id: L })).photos, [media("a.jpg"), media("b c.jpg"), "https://images.unsplash.com/x.jpg", media("d.jpg"), other("e.jpg")]);
  assert.equal((await db.collection("users").findOne({ _id: U })).profilePicture, media("profiles/u/p.jpg"));
  const hero = await db.collection("sitesettings").findOne({ _id: "home_hero" });
  assert.equal(hero.desktop.url, media("site/hero/desktop/h.jpg"));
  assert.equal(hero.desktop.width, 2805);
  assert.equal(hero.draft.desktop.url, media("site/hero/desktop/d.jpg"));
  assert.deepEqual((await db.collection("ai_chat_messages").findOne({ _id: M })).properties[0].photos, [media("listings/x/1.jpg"), other("f.jpg")]);
  assert.equal((await db.collection("bookings").findOne({ _id: B })).propertyImage, origin("a.jpg"), "collections outside the list are not touched");
  const undo = fs.readFileSync(undoFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(undo.length, 5); // photos, profilePicture, desktop, draft, properties
  assert.deepEqual(new Set(undo.map((u) => `${u.coll}.${u.field}`)), new Set(["listingproperties.photos", "users.profilePicture", "sitesettings.desktop", "sitesettings.draft", "ai_chat_messages.properties"]));

  const again = await rewrite().run({ uri, env: ENV }, quiet);
  assert.equal(again.changedLinks, 0, "a second run finds nothing to do");

  // An edit after the apply survives the undo; everything else goes back.
  await db.collection("users").updateOne({ _id: U }, { $set: { profilePicture: media("profiles/u/new.jpg") } });
  const u = await rewrite().run({ uri, env: ENV, undo: undoFile }, quiet);
  assert.equal(u.restored, 4);
  assert.equal(u.skippedChanged, 1);
  assert.equal((await db.collection("users").findOne({ _id: U })).profilePicture, media("profiles/u/new.jpg"));
  assert.deepEqual((await db.collection("listingproperties").findOne({ _id: L })).photos, [origin("a.jpg"), cdn("b c.jpg"), "https://images.unsplash.com/x.jpg", media("d.jpg"), other("e.jpg")]);
  assert.equal((await db.collection("sitesettings").findOne({ _id: "home_hero" })).desktop.url, origin("site/hero/desktop/h.jpg"));
  fs.unlinkSync(undoFile);
});

test("refuses to run without an https media base", () => {
  assert.throws(() => rewrite().config({ DO_SPACES_BUCKET: "b", REGION: "r", MEDIA_BASE_URL: "http://media.example.com" }), /MEDIA_BASE_URL/);
});
