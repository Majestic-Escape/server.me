// What a log row may hold about a request, a mail or a webhook (docs/admin-logs.md).
// The admin logs show everything an admin needs to answer what / where / how / when / who;
// this file is the other half of that promise. The rules, in order of strength:
//  1. a KEY that names a secret (password, otp, token, card number, ...) never keeps its value;
//  2. a VALUE that looks like a secret (JWT, bearer token, card number, long token) never
//     survives, whatever its key is called;
//  3. sign-in, payment, KYC and bank routes keep only a short allow-list of fields;
//  4. everything is bounded (string, array, key and depth limits, then a size cap), so no value
//     can make a row large, and a hostile key cannot pollute a prototype or break a query.
// Pure functions, no database, no I/O: they are cheap and are unit tested on their own.
const HIDDEN = "[hidden]";

// C0/C1 controls, and the Unicode line/paragraph separators (built from code points: a raw U+2028 in source breaks a regex literal)
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;
const SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028, 0x2029)}]+`, "g");

/** A bounded one-line string without control characters; undefined when empty. */
function clean(value, max) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).replace(CONTROL_CHARS, " ").replace(SEPARATORS, " ").replace(/ {2,}/g, " ").trim();
  return text ? text.slice(0, max) : undefined;
}
const finite = (n) => (Number.isFinite(Number(n)) && n !== null && n !== "" ? Number(n) : undefined);
/** Drops undefined keys: the driver would store them as null. */
function compact(doc) {
  const out = {};
  for (const [k, v] of Object.entries(doc)) if (v !== undefined) out[k] = v;
  return out;
}

// --- keys --------------------------------------------------------------------
const words = (key) =>
  String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const SECRET_WORDS = new Set([
  "password", "passwd", "pwd", "passcode", "passphrase", "secret", "token", "otp", "cvv", "cvc", "csc", "authorization", "cookie", "cookies",
  "apikey", "signature", "credential", "credentials", "pin", "mpin", "aadhaar", "aadhar", "passport", "pan", "ifsc", "iban", "vpa", "expiry",
  "expiration", "session", "sid", "jwt", "bearer",
]);
const KEY_QUALIFIERS = new Set(["api", "private", "secret", "access", "auth", "signing", "encryption", "client"]);
const CODE_QUALIFIERS = new Set(["auth", "verification", "verify", "login", "security", "sign", "signin", "otp", "access", "reset", "confirmation"]);
const NUMBER_LAST = new Set(["number", "no", "num", "nr"]);
const NUMBER_QUALIFIERS = new Set(["card", "account", "acct", "acc", "pan", "aadhaar", "aadhar", "passport", "document", "doc", "licence", "license", "id", "tax", "gst", "bank", "identity", "kyc", "ssn"]);

/** True when the name of a field says its value is a secret. `o.keep`: lower-case names that are safe in this context. */
function isSecretKey(key, o = {}) {
  const w = words(key);
  if (!w.length) return false;
  if (o.keep && o.keep.has(String(key).toLowerCase())) return false;
  if (w.some((x) => SECRET_WORDS.has(x))) return true;
  const last = w[w.length - 1];
  if (last === "key" && (w.length === 1 ? !!o.queryMode : w.some((x) => KEY_QUALIFIERS.has(x)))) return true;
  if (last === "code" && (w.length === 1 ? o.hideCode !== false : w.slice(0, -1).some((x) => CODE_QUALIFIERS.has(x)))) return true;
  if (NUMBER_LAST.has(last) && w.slice(0, -1).some((x) => NUMBER_QUALIFIERS.has(x))) return true;
  if (w[0] === "upi" && (w.length === 1 || (w.length === 2 && ["id", "address", "handle"].includes(w[1])))) return true;
  return false;
}
// a key that is not safe to use as a database field name or to copy onto an object
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const safeKey = (k) => String(k).replace(/[\u0000-\u001f.]/g, "_").replace(/^\$/, "_").slice(0, 60);

// --- values ------------------------------------------------------------------
const JWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const TOKEN_LIKE = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{32,}$/;
const DATA_URI = /^data:([\w.+-]+\/[\w.+-]+)?(?:;[^,]*)?,/i;

function luhn(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const SENSITIVE_QUERY = (k) => isSecretKey(k, { queryMode: true });
/** A link with the value of every secret-looking query parameter hidden. */
function scrubUrl(value) {
  try {
    const u = new URL(value);
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY(k) || /^x-amz-(credential|security-token|signature)$/i.test(k)) {
        u.searchParams.set(k, HIDDEN);
        changed = true;
      }
    }
    const path = realPath(u.pathname); // a token in the path (an approval or reset link) is as secret as one in the query
    if (path !== u.pathname) {
      u.pathname = path;
      changed = true;
    }
    return changed ? u.toString().replace(/%5Bhidden%5D/gi, HIDDEN) : value;
  } catch {
    return value;
  }
}

/** A text that may span lines (a mail): paragraphs kept, control characters gone, links without their secrets, bounded. */
function multiline(value, max) {
  if (value === undefined || value === null) return undefined;
  const text = String(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]+/g, " ")
    .replace(SEPARATORS, " ")
    .replace(/https?:\/\/[^\s<>"')]+/gi, (url) => scrubUrl(url))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text ? text.slice(0, max) : undefined;
}

/** A string value made safe: secrets replaced, then cleaned and bounded. */
function scrubString(value, max) {
  let truncated = false;
  if (value.length > 4096) {
    // too long to be a secret token or a card number, and too long to scan (a pattern over 20 MB overflows the regex engine): look at the start only
    const data = DATA_URI.exec(value.slice(0, 256));
    if (data) return `[data: ${data[1] || "unknown"}, ~${Math.max(1, Math.round((value.length * 0.75) / 1024))} KB]`;
    value = value.slice(0, max + 50);
    truncated = true;
  }
  const trimmed = value.trim();
  if (JWT.test(trimmed) || /^(Bearer|Basic)\s+\S{8,}/i.test(trimmed)) return "[token]";
  if (/^[\d -]{13,23}$/.test(trimmed)) {
    const digits = trimmed.replace(/[ -]/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return "[card number]";
  }
  const data = DATA_URI.exec(trimmed);
  if (data) return `[data: ${data[1] || "unknown"}, ~${Math.max(1, Math.round((trimmed.length * 0.75) / 1024))} KB]`;
  if (!UUID.test(trimmed) && !OBJECT_ID.test(trimmed) && TOKEN_LIKE.test(trimmed)) return "[token]";
  const text = /^https?:\/\//i.test(trimmed) ? scrubUrl(trimmed) : value;
  const one = String(text).replace(CONTROL_CHARS, " ").replace(SEPARATORS, " ").replace(/ {2,}/g, " ").trim();
  return one.length > max || truncated ? `${one.slice(0, max)}…` : one;
}

// --- masks -------------------------------------------------------------------
function maskEmail(value) {
  const s = String(value ?? "").trim();
  const at = s.lastIndexOf("@");
  if (at < 1 || /\s/.test(s) || at === s.length - 1) return HIDDEN;
  const local = s.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***${s.slice(at)}`.slice(0, 120);
}
const maskVpa = maskEmail;
function maskDigits(value, minDigits) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < minDigits) return HIDDEN;
  return `${"*".repeat(digits.length - 4)}${digits.slice(-4)}`;
}
const maskPhone = (value) => maskDigits(value, 7);
const maskAccount = (value) => maskDigits(value, 5);

// --- the walk ----------------------------------------------------------------
const DEFAULTS = { maxString: 300, maxKeys: 40, maxItems: 20, maxDepth: 5 };

function walk(value, o, depth, seen) {
  if (value === null) return null;
  const t = typeof value;
  if (t === "string") return scrubString(value, o.maxString);
  if (t === "number") return Number.isFinite(value) ? value : null;
  if (t === "boolean") return value;
  if (t === "bigint") return String(value);
  if (t !== "object") return undefined; // function, symbol, undefined: not data
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
  if (depth >= o.maxDepth) return "[too deep]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = value.slice(0, o.maxItems).map((item) => {
        const v = walk(item, o, depth + 1, seen);
        return v === undefined ? null : v;
      });
      if (value.length > o.maxItems) out.push(`…+${value.length - o.maxItems} more`);
      return out;
    }
    const out = {};
    const entries = Object.entries(value);
    let kept = 0;
    for (const [rawKey, v] of entries) {
      if (UNSAFE_KEYS.has(rawKey)) continue;
      if (kept >= o.maxKeys) break;
      const lower = rawKey.toLowerCase();
      let next;
      if (o.mask && typeof v !== "object" && v !== null && v !== undefined) {
        const w = words(rawKey);
        if (w.includes("email")) next = maskEmail(v);
        else if (w.includes("vpa")) next = maskVpa(v);
        else if (lower === "account_number" || (w.includes("account") && w.includes("number"))) next = maskAccount(v);
        else if (w.includes("contact") || w.includes("phone") || w.includes("mobile")) next = maskPhone(v);
      }
      if (next === undefined && o.cardOnly && o.cardOnly.parent === lower && v && typeof v === "object") {
        // a payment card: only what identifies the kind of card, never what could be used to pay
        next = {};
        for (const [ck, cv] of Object.entries(v)) {
          if (UNSAFE_KEYS.has(ck)) continue;
          next[safeKey(ck)] = o.cardOnly.allow.has(ck.toLowerCase()) ? walk(cv, o, depth + 2, seen) : HIDDEN;
        }
      }
      if (next === undefined) next = isSecretKey(rawKey, o) ? HIDDEN : walk(v, o, depth + 1, seen);
      if (next === undefined) continue;
      out[safeKey(rawKey)] = next;
      kept += 1;
    }
    if (entries.length > o.maxKeys) out["…"] = `${entries.length - o.maxKeys} more keys`;
    return out;
  } finally {
    seen.delete(value);
  }
}

/** A JSON-safe, bounded copy of `value` with every secret hidden. */
function scrub(value, options = {}) {
  return walk(value, { ...DEFAULTS, ...options }, 0, new Set());
}

/** The JSON of `value` when it is at most `max` characters; otherwise a short note and a preview. */
function cappedJson(value, max) {
  if (value === undefined) return undefined;
  const json = JSON.stringify(value);
  if (json.length <= max) return value;
  return { _truncated: true, size: json.length, preview: `${json.slice(0, 250)}…` };
}

/** The query string as an object (secret parameters hidden), or undefined when there is none. */
function scrubQuery(query) {
  if (!query || typeof query !== "object") return undefined;
  const out = scrub(query, { maxKeys: 20, maxString: 120, queryMode: true });
  return out && Object.keys(out).length ? out : undefined;
}

// Sign-in, payment, KYC and bank routes keep only the fields that say who or which record: never free text, never a number.
const SENSITIVE_ROUTE = /(login|logout|register|signin|signup|otp|password|reset|forgot|verify|kyc|bank|payout|payment|razorpay|token|auth|card|upi|account|pan|aadhaar|identity|secret|credential|webhook)/i;
const SAFE_BODY_KEYS = new Set(["email", "firstname", "lastname", "name", "phone", "mobile", "bookingid", "propertyid", "orderid", "paymentid", "amount", "currency", "usertype", "role", "hostid", "userid", "type", "status"]);

/**
 * The body of a write, for the request log: `{ body, hidden? }`, or undefined when there is nothing to show.
 * `hidden` is true on a sensitive route, where everything outside a short allow-list is replaced.
 */
function scrubBody(body, route) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return { body: { _type: "string", length: body.length } };
  if (Buffer.isBuffer(body)) return { body: { _type: "bytes", length: body.length } };
  if (typeof body !== "object") return undefined;
  if (Array.isArray(body) ? body.length === 0 : Object.keys(body).length === 0) return undefined;
  if (SENSITIVE_ROUTE.test(String(route || ""))) {
    if (Array.isArray(body)) return { body: { _type: "array", length: body.length }, hidden: true };
    const out = {};
    for (const [k, v] of Object.entries(body).slice(0, 40)) {
      if (UNSAFE_KEYS.has(k)) continue;
      out[safeKey(k)] = SAFE_BODY_KEYS.has(k.toLowerCase()) && !isSecretKey(k) ? walk(v, { ...DEFAULTS, maxString: 120 }, 1, new Set()) : HIDDEN;
    }
    return { body: out, hidden: true };
  }
  return { body: cappedJson(scrub(body), 1500) };
}

/** A webhook payload that was signed by the provider: kept whole, with the payer and the bank masked. */
function scrubWebhook(payload) {
  const out = scrub(payload, {
    maxKeys: 60,
    maxString: 300,
    maxDepth: 7,
    mask: true,
    hideCode: false,
    keep: new Set(["ifsc", "upi_transaction_id", "bank_transaction_id"]),
    cardOnly: { parent: "card", allow: new Set(["id", "entity", "last4", "network", "type", "issuer", "international", "emi", "sub_type"]) },
  });
  return cappedJson(out, 9000);
}

// --- paths, links and headers --------------------------------------------------
/** A URL path as it was asked for (ids kept), with no query string and no value that is a person's address or a secret. */
function realPath(url) {
  const path = String(url || "").split("?")[0].split("#")[0];
  const out = clean(
    path
      .split("/")
      .map((seg) => {
        if (OBJECT_ID.test(seg) || UUID.test(seg)) return seg;
        if (seg.includes("@")) return ":email";
        if (/^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{20,}$/.test(seg)) return ":token";
        if (seg.length > 32) return ":long"; // a JWT (it has dots), a long token, anything that is not a short word
        return seg;
      })
      .join("/"),
    300,
  );
  return out || "/";
}

/** Where a request came from: the page's address without its query string, fragment or any token in its path. */
function refererPath(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return clean(`${u.origin}${realPath(u.pathname)}`, 250);
  } catch {
    return undefined;
  }
}

const HEADER_KEEP = new Set(["accept", "accept-language", "content-type", "content-length", "origin", "x-requested-with", "x-forwarded-proto", "cf-ipcountry", "cf-ray", "sec-fetch-site", "sec-fetch-mode"]);
/** The request headers that explain how a call arrived. Never a credential: an allow-list, not a block-list. */
function headersOf(req) {
  const src = (req && req.headers) || {};
  const out = {};
  for (const [name, v] of Object.entries(src)) {
    const k = name.toLowerCase();
    if (k === "referer") {
      const r = refererPath(Array.isArray(v) ? v[0] : v);
      if (r) out.referer = r;
    } else if (HEADER_KEEP.has(k) || /^x-(app|client)-[a-z0-9-]{1,30}$/.test(k)) {
      const c = clean(Array.isArray(v) ? v.join(", ") : v, 150);
      if (c) out[k] = c;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

module.exports = {
  HIDDEN,
  clean,
  finite,
  compact,
  multiline,
  isSecretKey,
  scrub,
  scrubString,
  scrubQuery,
  scrubBody,
  scrubWebhook,
  cappedJson,
  realPath,
  refererPath,
  headersOf,
  maskEmail,
  maskVpa,
  maskPhone,
  maskAccount,
};
