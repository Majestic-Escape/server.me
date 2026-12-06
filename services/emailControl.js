// Platform email switch (admin Settings). One SiteSetting document,
// "email_control": { enabled, keepSignInCodes, version, updatedBy, updatedAt }.
//
// Brevo's free plan allows 300 mails a day and every mail the platform sends
// counts, so the owner can switch emails off. While they are off:
//  - admin sign-in codes are ALWAYS sent (an admin must be able to sign in to
//    switch emails back on);
//  - guest and host sign-in codes follow `keepSignInCodes`;
//  - everything else is dropped and logged as blocked, never queued, so
//    switching back on cannot release a burst of old mail.
//
// Never saved, or a stored value that is not a boolean = DEFAULTS (everything
// on), which is how the platform behaved before this switch existed. Reads
// fail open (a database blip must never stop a sign-in code) and answer from
// a short per-instance cache: the instance that saved sees it at once, the
// other server within EMAIL_CONTROL_CACHE_MS (15 s). Every change and its audit
// row are written in one transaction (fail closed: no audit row, no change).
const mongoose = require("mongoose");
const SiteSetting = require("../models/SiteSetting");

const DOC_ID = "email_control";
const KEYS = ["enabled", "keepSignInCodes"];
const DEFAULTS = Object.freeze({ enabled: true, keepSignInCodes: true });

const coll = () => SiteSetting.collection;

function view(doc) {
  const out = {};
  for (const k of KEYS) out[k] = doc && typeof doc[k] === "boolean" ? doc[k] : DEFAULTS[k];
  return out;
}

/**
 * What a kind of mail may do in a state.
 * kind: "admin_code" (admin sign-in code) | "code" (guest/host sign-in or registration code) | anything else = ordinary mail.
 */
function decide(control, kind) {
  if (kind === "admin_code" || control.enabled) return { allowed: true };
  if (kind === "code") return control.keepSignInCodes ? { allowed: true } : { allowed: false, reason: "codes_off" };
  return { allowed: false, reason: "emails_off" };
}

// --- reads (fail open, cached per instance) --------------------------------
let cached = null; // { value, at }
let lastKnown = null; // the last answer the database (or a save) gave
let inflight = null;

function cacheMs() {
  const n = Number(process.env.EMAIL_CONTROL_CACHE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 15000;
}

async function readState() {
  try {
    // Not connected (a script, a unit test): answer at once instead of letting the driver queue the read.
    if (mongoose.connection.readyState !== 1) return lastKnown || DEFAULTS;
    const doc = await coll().findOne({ _id: DOC_ID }, { projection: { enabled: 1, keepSignInCodes: 1 } });
    lastKnown = view(doc);
    cached = { value: lastKnown, at: Date.now() };
    return lastKnown;
  } catch (err) {
    console.error("[email-control] read failed, using the last known setting", err && (err.code || err.name || err.message));
    return lastKnown || DEFAULTS;
  }
}

async function getState() {
  const ttl = cacheMs();
  if (ttl > 0 && cached && Date.now() - cached.at < ttl) return cached.value;
  if (ttl === 0) return readState();
  if (!inflight) inflight = readState().finally(() => (inflight = null));
  return inflight;
}

/** For the admin screen: always the primary, never the cache. */
async function getAdmin() {
  const doc = await coll().findOne({ _id: DOC_ID }, { projection: { enabled: 1, keepSignInCodes: 1, updatedAt: 1 }, readPreference: "primary" });
  return { control: view(doc), updatedAt: (doc && doc.updatedAt) || null };
}

// --- update ----------------------------------------------------------------
// Own keys from the allow-list only, real booleans only, at least one.
function parsePatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (!keys.length || !keys.every((k) => KEYS.includes(k) && typeof body[k] === "boolean")) return null;
  const patch = {};
  for (const k of keys) patch[k] = body[k];
  return patch;
}

// The singleton exists before the transaction, so the transaction never upserts.
async function ensureDoc() {
  try {
    await coll().updateOne({ _id: DOC_ID }, { $setOnInsert: { ...DEFAULTS, version: 0, updatedBy: null, updatedAt: null } }, { upsert: true });
  } catch (err) {
    if (!(err && err.code === 11000)) throw err; // a concurrent first save created it
  }
}

const result = (status, body) => ({ status, body });

/** PATCH /admin/email-control  { enabled?: boolean, keepSignInCodes?: boolean } */
async function update(req, actor, body) {
  const patch = parsePatch(body);
  if (!patch) {
    return result(400, { success: false, code: "INVALID_FIELDS", message: "Send enabled and/or keepSignInCodes as true or false", statusCode: 400 });
  }
  const adminAudit = require("./adminAudit");
  let saved = null;
  let session = null;
  try {
    await ensureDoc();
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      const doc = await coll().findOne({ _id: DOC_ID }, { session });
      const before = view(doc);
      const after = { ...before, ...patch };
      if (KEYS.every((k) => before[k] === after[k])) {
        saved = { changed: false, control: before, updatedAt: (doc && doc.updatedAt) || null };
        return;
      }
      const at = new Date();
      await coll().updateOne(
        { _id: DOC_ID },
        { $set: { ...after, updatedBy: new mongoose.Types.ObjectId(String(actor.id)), updatedAt: at }, $inc: { version: 1 } },
        { session },
      );
      await adminAudit.record(req, "email.control.update", { targetType: "SiteSetting", targetKey: DOC_ID }, { before, after }, { session });
      saved = { changed: true, control: after, updatedAt: at };
    });
  } catch (err) {
    // Rolled back, or (rarely) committed without confirmation: the admin screen re-reads either way.
    console.error("[email-control] save failed", err && (err.code || err.name || err.message));
    return result(503, { success: false, code: "EMAIL_CONTROL_SAVE_FAILED", message: "Couldn't save the change. Check the current setting and try again.", statusCode: 503 });
  } finally {
    if (session) await session.endSession().catch(() => {});
  }
  lastKnown = saved.control;
  cached = { value: saved.control, at: Date.now() };
  return result(200, { success: true, ...saved });
}

function __resetCache() {
  cached = null;
  lastKnown = null;
  inflight = null;
}

module.exports = { DOC_ID, DEFAULTS, decide, getState, getAdmin, update, __resetCache };
