// services/storage.js against a real HTTP endpoint that speaks S3 (path-style,
// like Cloudflare R2 behind S3_ENDPOINT): what each helper sends on the wire
// and the shapes it returns to its callers. Written before the aws-sdk v2 → v3
// move and kept identical across it. No network beyond 127.0.0.1.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");

const BUCKET = "test-bucket";
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");

// Minimal S3 server: PUT / HEAD / GET object, ListObjectsV2 (pages of
// `pageSize`), DeleteObjects (per-key errors from `denyDelete`). Every request
// is recorded; `putDelayMs` holds a PUT's reply and stores nothing when the
// client hangs up first.
function fakeS3() {
  const s = { objects: new Map(), requests: [], aborted: [], pageSize: 1000, denyDelete: new Set(), putDelayMs: 0, truncateWithoutToken: false, failAll: 0 };
  s.server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, "http://fake");
      const [, bucket = ""] = u.pathname.split("/");
      const key = decodeURIComponent(u.pathname.slice(bucket.length + 2));
      s.requests.push({ method: req.method, bucket, key, query: u.searchParams, headers: req.headers, body });
      const xml = (status, text) => res.writeHead(status, { "content-type": "application/xml" }).end(`<?xml version="1.0" encoding="UTF-8"?>\n${text}`);
      if (s.failAll) return xml(s.failAll, "<Error><Code>InternalError</Code><Message>We encountered an internal error.</Message></Error>");
      if (bucket !== BUCKET) return xml(404, "<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>");
      if (req.method === "PUT" && key) {
        const store = () => {
          s.objects.set(key, { body, contentType: req.headers["content-type"], cacheControl: req.headers["cache-control"], lastModified: new Date(Math.floor(Date.now() / 1000) * 1000) });
          res.writeHead(200, { etag: `"${md5(body)}"` }).end();
        };
        if (!s.putDelayMs) return store();
        const t = setTimeout(store, s.putDelayMs);
        res.on("close", () => {
          if (!res.writableEnded) {
            clearTimeout(t);
            s.aborted.push(key);
          }
        });
        return;
      }
      if ((req.method === "GET" || req.method === "HEAD") && key) {
        const o = s.objects.get(key);
        if (!o) return req.method === "HEAD" ? res.writeHead(404).end() : xml(404, `<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>${esc(key)}</Key></Error>`);
        res.writeHead(200, { "content-type": o.contentType, "content-length": o.body.length, "cache-control": o.cacheControl, etag: `"${md5(o.body)}"`, "last-modified": o.lastModified.toUTCString() });
        return res.end(req.method === "HEAD" ? undefined : o.body);
      }
      if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
        const prefix = u.searchParams.get("prefix") || "";
        const keys = [...s.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const from = Number(u.searchParams.get("continuation-token") || 0);
        const page = keys.slice(from, from + Math.min(s.pageSize, Number(u.searchParams.get("max-keys") || 1000)));
        const more = from + page.length < keys.length;
        const next = more && !s.truncateWithoutToken ? `<NextContinuationToken>${from + page.length}</NextContinuationToken>` : "";
        const contents = page.map((k) => `<Contents><Key>${esc(k)}</Key><LastModified>${s.objects.get(k).lastModified.toISOString()}</LastModified><ETag>"${md5(s.objects.get(k).body)}"</ETag><Size>${s.objects.get(k).body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`);
        return xml(200, `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${BUCKET}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>${more}</IsTruncated>${next}${contents.join("")}</ListBucketResult>`);
      }
      if (req.method === "POST" && u.searchParams.has("delete")) {
        const keys = [...body.toString("utf8").matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) => unesc(m[1]));
        const out = keys.map((k) => {
          if (s.denyDelete.has(k)) return `<Error><Key>${esc(k)}</Key><Code>AccessDenied</Code><Message>Access Denied</Message></Error>`;
          s.objects.delete(k);
          return `<Deleted><Key>${esc(k)}</Key></Deleted>`;
        });
        return xml(200, `<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${out.join("")}</DeleteResult>`);
      }
      return xml(400, "<Error><Code>NotImplemented</Code><Message>fake</Message></Error>");
    });
  });
  return s;
}

const s3 = fakeS3();
let storage;
const reqs = (method, pred = () => true) => s3.requests.filter((r) => r.method === method && pred(r));

test.before(async () => {
  await new Promise((resolve) => s3.server.listen(0, "127.0.0.1", resolve));
  Object.assign(process.env, {
    SPACES_MOCK: "0",
    S3_ENDPOINT: `http://127.0.0.1:${s3.server.address().port}`,
    MEDIA_BASE_URL: "https://media.example.test",
    DO_SPACES_BUCKET: BUCKET,
    DO_SPACES_KEY: "test-key",
    DO_SPACES_SECRET: "test-secret",
    REGION: "blr1",
  });
  delete process.env.SPACES_WRITE_PREFIX;
  for (const m of ["../../services/storage", "../../config/digitalOcean.config"]) delete require.cache[require.resolve(m)];
  storage = require("../../services/storage");
});
test.after(() => new Promise((resolve) => s3.server.close(resolve)));
test.beforeEach(() => {
  s3.objects.clear();
  s3.requests.length = 0;
  s3.aborted.length = 0;
  Object.assign(s3, { pageSize: 1000, putDelayMs: 0, truncateWithoutToken: false, failAll: 0 });
  s3.denyDelete.clear();
});

test("putObject: one path-style PUT to the S3_ENDPOINT, public-read, Content-Type + Cache-Control kept; returns the media link", async () => {
  const key = "listings/0123456789abcdef01234567/ä b+c.jpg";
  const body = crypto.randomBytes(70 * 1024);
  const url = await storage.putObject(key, body, "image/jpeg");
  assert.equal(url, "https://media.example.test/listings/0123456789abcdef01234567/%C3%A4%20b%2Bc.jpg");
  assert.equal(url, storage.publicUrl(key));
  const [put, ...more] = reqs("PUT");
  assert.equal(more.length, 0, "a single PUT (no multipart below 5 MB)");
  assert.equal(put.bucket, BUCKET, "path-style: the bucket is the first path segment");
  assert.equal(put.key, key);
  assert.equal(put.headers["x-amz-acl"], "public-read");
  assert.equal(put.headers["content-type"], "image/jpeg");
  assert.equal(put.headers["cache-control"], storage.IMMUTABLE_CACHE_CONTROL);
  assert.match(put.headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/auto\/s3\/aws4_request, /, "SigV4 with region auto (R2)");
  assert.ok(s3.objects.get(key).body.equals(body), "the bytes arrive unchanged");

  await storage.putObject("site/hero/x.json", Buffer.from("{}"), "application/json", { cacheControl: "no-cache" });
  assert.equal(s3.objects.get("site/hero/x.json").cacheControl, "no-cache", "a caller's Cache-Control wins");
  assert.equal(s3.objects.get("site/hero/x.json").contentType, "application/json");
});

test("putObject: an AbortSignal really stops the request (nothing stored), a later PUT works", async () => {
  s3.putDelayMs = 3000;
  const ac = new AbortController();
  const started = Date.now();
  const p = storage.putObject("listings/aborted.jpg", Buffer.alloc(1024, 1), "image/jpeg", { signal: ac.signal });
  setTimeout(() => ac.abort(), 150);
  await assert.rejects(p, (e) => e.name === "AbortError" && e.code === "ABORTED");
  assert.ok(Date.now() - started < 2500, "rejected when aborted, not when the server answered");
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(s3.aborted, ["listings/aborted.jpg"], "the server saw the client hang up");
  assert.equal(s3.objects.has("listings/aborted.jpg"), false);
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(storage.putObject("listings/pre.jpg", Buffer.alloc(1), "image/jpeg", { signal: pre.signal }), (e) => e.code === "ABORTED");
  assert.equal(reqs("PUT", (r) => r.key === "listings/pre.jpg").length, 0, "an already-aborted signal sends nothing");
  s3.putDelayMs = 0;
  assert.equal(await storage.putObject("listings/after.jpg", Buffer.alloc(8, 2), "image/jpeg"), "https://media.example.test/listings/after.jpg");
});

test("putObject: a failed PUT rejects (the caller decides), nothing outside SPACES_WRITE_PREFIX is sent", async () => {
  s3.failAll = 500;
  await assert.rejects(storage.putObject("listings/x.jpg", Buffer.alloc(4), "image/jpeg"), (e) => e instanceof Error && /internal error/i.test(e.message));
  s3.failAll = 0;
  const sent = s3.requests.length;
  process.env.SPACES_WRITE_PREFIX = "_qa/";
  try {
    await assert.rejects(storage.putObject("listings/x.jpg", Buffer.alloc(4), "image/jpeg"), (e) => e.code === "WRITE_PREFIX");
  } finally {
    delete process.env.SPACES_WRITE_PREFIX;
  }
  assert.equal(s3.requests.length, sent, "a refused key never reaches the bucket");
});

test("headObject and getObject: shapes for present objects, null for missing ones", async () => {
  const body = Buffer.from("hello variant");
  await storage.putObject("k/v1/w320.webp", body, "image/webp");
  const h = await storage.headObject("k/v1/w320.webp");
  assert.deepEqual(Object.keys(h).sort(), ["cacheControl", "contentType", "etag", "lastModified", "size"]);
  assert.equal(h.size, body.length);
  assert.equal(h.contentType, "image/webp");
  assert.equal(h.cacheControl, storage.IMMUTABLE_CACHE_CONTROL);
  assert.equal(h.etag, `"${md5(body)}"`);
  assert.ok(h.lastModified instanceof Date && !Number.isNaN(h.lastModified.getTime()));
  assert.equal(await storage.headObject("k/missing.webp"), null);

  const g = await storage.getObject("k/v1/w320.webp");
  assert.deepEqual(Object.keys(g).sort(), ["body", "contentType"]);
  assert.ok(Buffer.isBuffer(g.body) && g.body.equals(body));
  assert.equal(g.contentType, "image/webp");
  assert.equal(await storage.getObject("k/missing.webp"), null);

  s3.failAll = 503;
  await assert.rejects(storage.headObject("k/v1/w320.webp"));
  await assert.rejects(storage.getObject("k/v1/w320.webp"));
});

test("listKeys: follows continuation tokens, honours the limit, refuses a truncated page without a token", async () => {
  for (let i = 0; i < 5; i += 1) await storage.putObject(`m.jpg/v1/w${160 * (i + 1)}.webp`, Buffer.alloc(i + 1), "image/webp");
  await storage.putObject("other.jpg", Buffer.alloc(1), "image/jpeg");
  s3.pageSize = 2;
  s3.requests.length = 0;
  const all = await storage.listKeys("m.jpg/");
  assert.deepEqual(
    all.map((o) => o.key),
    ["m.jpg/v1/w160.webp", "m.jpg/v1/w320.webp", "m.jpg/v1/w480.webp", "m.jpg/v1/w640.webp", "m.jpg/v1/w800.webp"],
  );
  assert.deepEqual(Object.keys(all[0]).sort(), ["key", "lastModified", "size"]);
  assert.deepEqual(all.map((o) => o.size), [1, 2, 3, 4, 5]);
  assert.ok(all.every((o) => o.lastModified instanceof Date));
  const lists = reqs("GET", (r) => r.query.get("list-type") === "2");
  assert.equal(lists.length, 3, "three pages of two");
  assert.equal(lists[0].query.get("prefix"), "m.jpg/");
  assert.equal((await storage.listKeys("m.jpg/", { limit: 3 })).length, 3);
  assert.deepEqual(await storage.listKeys("nothing/"), []);
  s3.truncateWithoutToken = true;
  await assert.rejects(storage.listKeys("m.jpg/"), (e) => e.code === "LIST_INCOMPLETE");
});

test("deleteObjects: one POST ?delete per 1000 keys, per-key errors reported, a failed request fails its batch", async () => {
  for (const k of ["a.jpg", "b.jpg", "c&<d>.jpg"]) await storage.putObject(k, Buffer.alloc(1), "image/jpeg");
  s3.denyDelete.add("b.jpg");
  const r = await storage.deleteObjects(["a.jpg", "b.jpg", "c&<d>.jpg", "a.jpg", "never-existed.jpg"]);
  assert.deepEqual(r.deleted.sort(), ["a.jpg", "c&<d>.jpg", "never-existed.jpg"]);
  assert.deepEqual(r.failed, [{ key: "b.jpg", code: "AccessDenied", message: "Access Denied" }]);
  assert.deepEqual([...s3.objects.keys()], ["b.jpg"]);
  const posts = reqs("POST", (q) => q.query.has("delete"));
  assert.equal(posts.length, 1);
  assert.ok(posts[0].headers["content-md5"] || Object.keys(posts[0].headers).some((h) => h.startsWith("x-amz-checksum-")), "DeleteObjects carries the integrity header S3 requires");

  s3.requests.length = 0;
  const many = Array.from({ length: 1001 }, (_, i) => `bulk/${i}.jpg`);
  const big = await storage.deleteObjects(many);
  assert.equal(big.deleted.length, 1001);
  assert.equal(reqs("POST").length, 2, "1000 + 1");

  s3.failAll = 500;
  const down = await storage.deleteObjects(["x.jpg", "y.jpg"]);
  assert.deepEqual(down.deleted, []);
  assert.deepEqual(down.failed.map((f) => f.key), ["x.jpg", "y.jpg"]);
  assert.ok(down.failed.every((f) => typeof f.code === "string" && f.code && typeof f.message === "string"), JSON.stringify(down.failed));

  s3.failAll = 0;
  s3.requests.length = 0;
  const guarded = await storage.deleteObjects(["site/hero/live.jpg"]);
  assert.deepEqual(guarded.failed.map((f) => f.code), ["PROTECTED"]);
  assert.equal(s3.requests.length, 0, "a protected key never reaches the bucket");
});

test("deleteImages: the master, its derived variants and any stray under its prefix go in one sweep", async () => {
  const master = "listings/0123456789abcdef01234567/p.jpg";
  await storage.putObject(master, Buffer.alloc(3), "image/jpeg");
  for (const k of storage.variantKeys(master).slice(0, 3)) await storage.putObject(k, Buffer.alloc(2), "image/webp");
  await storage.putObject(`${master}/v0/w100.webp`, Buffer.alloc(2), "image/webp"); // an older set
  await storage.putObject("listings/0123456789abcdef01234567/keep.jpg", Buffer.alloc(1), "image/jpeg");
  const r = await storage.deleteImages([master]);
  assert.deepEqual(r.deleted, [master]);
  assert.deepEqual(r.failed, []);
  assert.equal(r.objectsDeleted, 1 + storage.VARIANT_WIDTHS.length + 1);
  assert.deepEqual([...s3.objects.keys()], ["listings/0123456789abcdef01234567/keep.jpg"]);
});
