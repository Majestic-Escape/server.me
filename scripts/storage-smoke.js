#!/usr/bin/env node
// Release check for the S3 client (services/storage.js) against the real bucket: put, head, get, list and
// delete one object under _qa/maint-check/ (SPACES_WRITE_PREFIX=_qa/ refuses every other key). Run it from
// the new release directory with the API's env, before switching to that release:
//   sudo bash -c 'set -a; . /etc/majestic/api.env; set +a; cd /srv/releases/api/<id> && /opt/node24/bin/node scripts/storage-smoke.js'
process.env.SPACES_WRITE_PREFIX = "_qa/";
const storage = require("../services/storage");

(async () => {
  if (process.env.SPACES_MOCK === "1") throw new Error("SPACES_MOCK=1: this checks the real bucket");
  const key = `_qa/maint-check/${Date.now()}.txt`;
  console.log("put    ", await storage.putObject(key, Buffer.from("ok"), "text/plain", { cacheControl: "no-store" }));
  console.log("head   ", await storage.headObject(key));
  console.log("get    ", (await storage.getObject(key)).body.toString());
  console.log("list   ", (await storage.listKeys("_qa/maint-check/")).map((o) => o.key));
  const del = await storage.deleteObjects([key]);
  console.log("delete ", JSON.stringify(del));
  if (del.failed.length || (await storage.headObject(key)) !== null) throw new Error("the object was not deleted");
  console.log("OK");
})().catch((err) => {
  console.error("FAILED", err.name, err.code || "", err.message);
  process.exitCode = 1;
});
