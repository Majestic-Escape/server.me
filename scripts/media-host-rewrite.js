#!/usr/bin/env node
// Photos moved from DigitalOcean Spaces to Cloudflare R2 (2026-12): rewrite stored links from our Space's
// origin/CDN hosts to the media host. The objects were copied key for key (rclone check: 0 differences), so
// only the host changes: https://<bucket>.<region>[.cdn].digitaloceanspaces.com/<key> → <MEDIA_BASE_URL>/<key>.
//
// Owner-run. Dry run by default: counts per collection and field, plus links to other buckets (left alone).
// With --apply every change is appended to an undo file BEFORE it is written, and each update is guarded by the
// old value, so a document edited in the meantime is skipped, never overwritten. --undo=<file> puts the old
// values back the same way. Idempotent: links already on the media host are left alone (a second run does
// nothing). Every string anywhere inside the listed collections is considered (arrays, nested cards); no other
// collection is read or written.
//
//   node scripts/media-host-rewrite.js [--uri="<DB_URI>"] [--apply] [--undo-file=<path>] [--undo=<file>] [--verify]
//
//   --apply          write the new links (default: report only)
//   --undo-file      where --apply records the old values (default ./media-host-rewrite.undo.<time>.jsonl)
//   --undo=<file>    restore the old values recorded by an --apply run
//   --verify         HEAD every new link on the media host first; --apply refuses if any is missing
//
//   env: DB_URI (or --uri), DO_SPACES_BUCKET, REGION, MEDIA_BASE_URL. Nothing secret is printed.
require("dotenv").config();
const fs = require("fs");
const mongoose = require("mongoose");

// Collections that hold photo / banner links (listings, profile pictures, homepage banner, widget stay cards,
// older content collections). Audit logs keep bare keys and history is not rewritten.
const COLLECTIONS = ["listingproperties", "users", "admins", "sitesettings", "ai_chat_messages", "blogs", "experiences", "properties", "stays"];

function config(env = process.env) {
  const bucket = String(env.DO_SPACES_BUCKET || "");
  const region = String(env.REGION || "");
  const media = String(env.MEDIA_BASE_URL || "").replace(/\/+$/, "");
  if (!bucket || !region || !/^https:\/\/[a-z0-9.-]+$/i.test(media)) throw new Error("DO_SPACES_BUCKET, REGION and an https MEDIA_BASE_URL are required");
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return {
    media,
    ours: new RegExp(`^https://${esc(bucket)}\\.${esc(region)}(?:\\.cdn)?\\.digitaloceanspaces\\.com/`, "i"),
    anySpace: /^https?:\/\/[^/]*digitaloceanspaces\.com\//i,
  };
}

// The new value of `v` (any JSON-ish value) and how many links changed / other-bucket links seen.
function rewriteValue(v, cfg, stats = { changed: 0, others: 0 }) {
  if (typeof v === "string") {
    if (cfg.ours.test(v)) {
      stats.changed += 1;
      return v.replace(cfg.ours, `${cfg.media}/`);
    }
    if (cfg.anySpace.test(v)) stats.others += 1;
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => rewriteValue(x, cfg, stats));
  if (v && typeof v === "object" && !(v instanceof Date) && !(v instanceof mongoose.Types.ObjectId) && !Buffer.isBuffer(v)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = rewriteValue(x, cfg, stats);
    return out;
  }
  return v;
}

const idOut = (id) => (id instanceof mongoose.Types.ObjectId ? { $oid: String(id) } : id);
const idIn = (id) => (id && typeof id === "object" && id.$oid ? new mongoose.Types.ObjectId(id.$oid) : id);

async function verifyLinks(urls, log) {
  let missing = 0;
  const list = [...urls];
  for (let i = 0; i < list.length; i += 8) {
    await Promise.all(
      list.slice(i, i + 8).map(async (u) => {
        try {
          const r = await fetch(u, { method: "HEAD" });
          if (!r.ok) {
            missing += 1;
            log(`[verify] ${r.status} ${u}`);
          }
        } catch (e) {
          missing += 1;
          log(`[verify] ${e.message} ${u}`);
        }
      }),
    );
  }
  return missing;
}

async function run(opts = {}, log = console.log) {
  const cfg = config(opts.env || process.env);
  const uri = opts.uri || (opts.env || process.env).DB_URI;
  if (!uri) throw new Error("DB_URI (or --uri) is required");
  const conn = await mongoose.createConnection(uri).asPromise();
  const db = conn.db;
  const summary = { changedLinks: 0, changedDocs: 0, skippedChanged: 0, otherBucketLinks: 0, byField: {}, undoFile: null, restored: 0 };
  try {
    if (opts.undo) {
      for (const line of fs.readFileSync(opts.undo, "utf8").split("\n").filter(Boolean)) {
        const r = JSON.parse(line);
        const res = await db.collection(r.coll).updateOne({ _id: idIn(r._id), [r.field]: r.new }, { $set: { [r.field]: r.old } });
        if (res.modifiedCount) summary.restored += 1;
        else summary.skippedChanged += 1;
      }
      log(`[media-host] undo: restored ${summary.restored} field(s), skipped ${summary.skippedChanged} changed since`);
      return summary;
    }
    const plan = [];
    const newLinks = new Set();
    for (const coll of COLLECTIONS) {
      for await (const doc of db.collection(coll).find({})) {
        for (const [field, value] of Object.entries(doc)) {
          if (field === "_id") continue;
          const stats = { changed: 0, others: 0 };
          const next = rewriteValue(value, cfg, stats);
          summary.otherBucketLinks += stats.others;
          if (!stats.changed) continue;
          summary.changedLinks += stats.changed;
          summary.byField[`${coll}.${field}`] = (summary.byField[`${coll}.${field}`] || 0) + stats.changed;
          plan.push({ coll, _id: doc._id, field, old: value, new: next });
          JSON.stringify(next).replace(new RegExp(`${cfg.media.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^"]+`, "g"), (m) => newLinks.add(m));
        }
      }
    }
    summary.changedDocs = new Set(plan.map((p) => `${p.coll}:${p._id}`)).size;
    log(`[media-host] links to rewrite ${summary.changedLinks} in ${summary.changedDocs} document(s); links to other buckets left alone ${summary.otherBucketLinks}`);
    for (const [k, n] of Object.entries(summary.byField)) log(`  ${k}: ${n}`);
    if (opts.verify) {
      const missing = await verifyLinks(newLinks, log);
      summary.missing = missing;
      log(`[verify] ${newLinks.size - missing}/${newLinks.size} new links answer on the media host`);
      if (missing && opts.apply) throw new Error(`${missing} new link(s) are missing on the media host; nothing written`);
    }
    if (!opts.apply) {
      if (plan.length) log("[media-host] dry run: re-run with --apply to write");
      return summary;
    }
    const undoFile = opts.undoFile || `./media-host-rewrite.undo.${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
    summary.undoFile = undoFile;
    const fd = fs.openSync(undoFile, "a");
    try {
      for (const p of plan) {
        fs.writeSync(fd, JSON.stringify({ coll: p.coll, _id: idOut(p._id), field: p.field, old: p.old, new: p.new }) + "\n");
        fs.fsyncSync(fd);
        const res = await db.collection(p.coll).updateOne({ _id: p._id, [p.field]: p.old }, { $set: { [p.field]: p.new } });
        if (!res.modifiedCount) summary.skippedChanged += 1;
      }
    } finally {
      fs.closeSync(fd);
    }
    log(`[media-host] wrote ${plan.length - summary.skippedChanged} field(s); skipped ${summary.skippedChanged} edited meanwhile; undo file ${undoFile}`);
    return summary;
  } finally {
    await conn.close();
  }
}

function parseArgs(argv) {
  const get = (name) => {
    const a = argv.find((x) => x.startsWith(`--${name}=`));
    return a ? a.slice(name.length + 3).replace(/^"|"$/g, "") : undefined;
  };
  return { uri: get("uri"), apply: argv.includes("--apply"), verify: argv.includes("--verify"), undo: get("undo"), undoFile: get("undo-file") };
}

module.exports = { run, rewriteValue, config, COLLECTIONS };

if (require.main === module) {
  run(parseArgs(process.argv)).catch((err) => {
    console.error(`[media-host] failed: ${err.message}`);
    process.exit(1);
  });
}
