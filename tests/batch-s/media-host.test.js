// Photos on Cloudflare R2 (2026-12 move off DigitalOcean Spaces). With MEDIA_BASE_URL set, new links use the
// media host; links already stored on the old Spaces hosts still map to the same keys (deletes, ownership and
// reference checks keep working); and with S3_ENDPOINT set the S3 client talks to R2.
const test = require("node:test");
const assert = require("node:assert/strict");

function freshStorage(env) {
  for (const k of ["MEDIA_BASE_URL", "S3_ENDPOINT"]) delete process.env[k];
  Object.assign(process.env, { DO_SPACES_BUCKET: "majestic-escape-host-properties", REGION: "blr1", ...env });
  delete require.cache[require.resolve("../../services/storage")];
  return require("../../services/storage");
}

test("without MEDIA_BASE_URL, links stay on Spaces", () => {
  const s = freshStorage({});
  assert.equal(s.publicUrl("listings/a b.jpg"), "https://majestic-escape-host-properties.blr1.digitaloceanspaces.com/listings/a%20b.jpg");
  assert.equal(s.cdnUrl("k.jpg"), "https://majestic-escape-host-properties.blr1.cdn.digitaloceanspaces.com/k.jpg");
});

test("with MEDIA_BASE_URL, new links use the media host for masters and variants alike", () => {
  const s = freshStorage({ MEDIA_BASE_URL: "https://media.majesticescape.in" });
  assert.equal(s.publicUrl("listings/a b.jpg"), "https://media.majesticescape.in/listings/a%20b.jpg");
  assert.equal(s.cdnUrl("k.jpg/v1/w320.webp"), "https://media.majesticescape.in/k.jpg/v1/w320.webp");
});

test("keyFromUrl reads the media host and both old Spaces hosts as the same key", () => {
  const s = freshStorage({ MEDIA_BASE_URL: "https://media.majesticescape.in/" }); // trailing slash tolerated
  const key = "profiles/0123456789abcdef01234567/x.jpg";
  for (const u of [
    `https://media.majesticescape.in/${key}`,
    `https://majestic-escape-host-properties.blr1.digitaloceanspaces.com/${key}`,
    `https://majestic-escape-host-properties.blr1.cdn.digitaloceanspaces.com/${key}`,
  ]) assert.equal(s.keyFromUrl(u), key, u);
  for (const u of ["https://media.majesticescape.in.evil.com/x.jpg", "http://media.majesticescape.in/x.jpg", "https://evil.com/media.majesticescape.in/x.jpg"]) {
    assert.equal(s.keyFromUrl(u), null, u);
  }
});

test("spacesUrlRegex finds references on every host of our bucket and on nothing else", () => {
  const s = freshStorage({ MEDIA_BASE_URL: "https://media.majesticescape.in" });
  const re = s.spacesUrlRegex();
  for (const u of [
    "https://media.majesticescape.in/a.jpg",
    "https://MAJESTIC-ESCAPE-HOST-PROPERTIES.blr1.digitaloceanspaces.com/a.jpg",
    "https://majestic-escape-host-properties.blr1.cdn.digitaloceanspaces.com/a.jpg",
  ]) assert.ok(re.test(u), u);
  for (const u of ["https://media.majesticescape.in.evil.com/a.jpg", "https://xmedia.majesticescape.in/a.jpg", "https://other.blr1.digitaloceanspaces.com/a.jpg"]) {
    assert.ok(!re.test(u), u);
  }
});

test("S3 client: R2 endpoint, region auto and path-style with S3_ENDPOINT; Spaces otherwise", async () => {
  const load = (env) => {
    freshStorage(env);
    delete require.cache[require.resolve("../../config/digitalOcean.config")];
    return require("../../config/digitalOcean.config").getS3();
  };
  const r2 = load({ S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com" });
  assert.deepEqual([(await r2.config.endpoint()).hostname, (await r2.config.endpoint()).protocol], ["acct.r2.cloudflarestorage.com", "https:"]);
  assert.equal(await r2.config.region(), "auto");
  assert.equal(r2.config.forcePathStyle, true);
  const spaces = load({});
  assert.deepEqual([(await spaces.config.endpoint()).hostname, (await spaces.config.endpoint()).protocol], ["blr1.digitaloceanspaces.com", "https:"]);
  assert.equal(await spaces.config.region(), "blr1");
  assert.equal(spaces.config.forcePathStyle, false, "virtual-hosted: <bucket>.blr1.digitaloceanspaces.com");
});
