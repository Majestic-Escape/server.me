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
  "password", "passwd", "pwd", "pw", "passcode", "passkey", "passphrase", "secret", "token", "otp", "totp", "cvv", "cvc", "ccv", "csc", "authorization", "cookie", "cookies",
  "apikey", "signature", "sig", "credential", "credentials", "creds", "hmac", "xsrf", "pem", "mnemonic", "pin", "mpin", "aadhaar", "aadhar", "uidai", "passport", "pan", "ifsc", "iban",
  "vpa", "expiry", "expiration", "exp", "session", "sessid", "sid", "jwt", "bearer",
]);
// the name as one lower-case word (userpassword, CARDNUMBER, PHPSESSID): the word split above cannot see inside it
const SECRET_STEMS = /(password|passwd|passcode|passphrase|secret|token|cardnumber|cardno|cvv|cvc|accountnumber|accountno|accesskey|apikey|privatekey|sessionid|sessid|signature|authorization|aadhaar|aadhar|ifsc|validthru)/;
const KEY_QUALIFIERS = new Set(["api", "private", "secret", "access", "auth", "signing", "encryption", "client"]);
// a name that ends in "code" is a code a person types (sign-in, SMS, backup, recovery...) unless a word before it says it is an ordinary label
const HARMLESS_CODE_WORDS = new Set([
  "postal", "zip", "country", "currency", "language", "lang", "locale", "state", "area", "city", "coupon", "promo", "referral", "invite", "discount", "offer", "voucher", "hsn", "sac", "airport",
  "region", "dial", "calling", "error", "status", "http", "response", "product", "item", "sku", "plan", "tax", "colour", "color", "channel", "branch", "property", "booking", "order", "invoice",
  "receipt", "reference", "unit", "building", "room",
]);
const NUMBER_LAST = new Set(["number", "no", "num", "nr"]);
const NUMBER_QUALIFIERS = new Set(["card", "account", "acct", "acc", "pan", "aadhaar", "aadhar", "passport", "document", "doc", "licence", "license", "id", "tax", "gst", "bank", "identity", "kyc", "ssn", "routing"]);
const BANKISH = new Set(["bank", "beneficiary", "payout", "settlement", "fund"]);

/** True when the name of a field says its value is a secret. `o.keep`: lower-case names that are safe in this context. */
function isSecretKey(key, o = {}) {
  const w = words(key);
  if (!w.length) return false;
  if (o.keep && o.keep.has(String(key).toLowerCase())) return false;
  if (w.some((x) => SECRET_WORDS.has(x) || /^c(?:vv|vc|cv)\d*$/.test(x))) return true;
  if (SECRET_STEMS.test(String(key).toLowerCase().replace(/[^a-z0-9]/g, ""))) return true;
  const last = w[w.length - 1];
  if (w.includes("key") && (w.length === 1 || w.some((x) => KEY_QUALIFIERS.has(x)))) return true;
  if (last === "code") {
    if (w.length === 1) return o.hideCode !== false;
    if (!w.slice(0, -1).some((x) => HARMLESS_CODE_WORDS.has(x))) return true;
  }
  if (NUMBER_LAST.has(last) && w.slice(0, -1).some((x) => NUMBER_QUALIFIERS.has(x))) return true;
  if (["account", "acc", "acct"].includes(last) && w.some((x) => BANKISH.has(x))) return true;
  if (w.includes("upi") && (w.length === 1 || ["id", "address", "handle", "vpa"].includes(last))) return true;
  if (w.length === 1 && w[0] === "auth") return true;
  return false;
}
// a key that is not safe to use as a database field name or to copy onto an object
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const safeKey = (k) => String(k).replace(/[\u0000-\u001f.]/g, "_").replace(/^\$/, "_").slice(0, 60);

// --- values ------------------------------------------------------------------
const JWT = /^eyJ[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_=-]*$/;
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

const SENSITIVE_QUERY = (k) => isSecretKey(k, { queryMode: true }) || /^x-amz-(credential|security-token|signature)$/i.test(k);
/** A link with every secret in it hidden: query parameters, the fragment, a user:password part and a token in the path. */
function scrubUrl(value) {
  try {
    const u = new URL(value);
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY(k)) {
        u.searchParams.set(k, HIDDEN);
        changed = true;
      }
    }
    if (u.username || u.password) {
      u.username = HIDDEN;
      u.password = "";
      changed = true;
    }
    const fragment = u.hash.slice(1);
    if (fragment.includes("=")) {
      const params = new URLSearchParams(fragment); // #access_token=...&state=...
      let any = false;
      for (const k of [...params.keys()]) {
        if (SENSITIVE_QUERY(k)) {
          params.set(k, HIDDEN);
          any = true;
        }
      }
      if (any) {
        u.hash = params.toString();
        changed = true;
      }
    } else if (/^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{20,}$/.test(fragment)) {
      u.hash = HIDDEN;
      changed = true;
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

// A secret inside a sentence: the same things the whole-value checks catch, found anywhere in a text.
const INLINE_BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi;
const INLINE_JWT = /eyJ[A-Za-z0-9_-]{5,}={0,2}\.[A-Za-z0-9_-]{5,}={0,2}\.[A-Za-z0-9_=-]*/g;
const INLINE_PROVIDER_KEY = /\b(?:rzp_(?:live|test)_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g;
// "password is Hunter2!", "OTP: 123456": the value must contain a digit or a symbol, so "the token is expired" stays as it is
const INLINE_PHRASE = /\b(password|passwd|pwd|passcode|otp|cvv|cvc|secret|token|api[ _-]?key|verification code|security code|login code|sign[- ]in code)(\s*(?:is|=|:)\s*)([^\s,;&]*[0-9!@#$%^*][^\s,;&]*)/gi;
const INLINE_URL = /(?:https?|webcal):\/\/[^\s<>"')]+/gi;
const INLINE_CARD = /(?<!\d)(?:\d[ \-.\u00a0\u200b]?){12,18}\d(?!\d)/g;
const INLINE_LONG = /[A-Za-z0-9_-]{32,}/g;
function inlineScrub(text) {
  return text
    .replace(INLINE_BEARER, "$1 [token]")
    .replace(INLINE_JWT, "[token]")
    .replace(INLINE_PROVIDER_KEY, "[token]")
    .replace(INLINE_PHRASE, "$1$2[hidden]")
    .replace(INLINE_URL, (url) => scrubUrl(url))
    .replace(INLINE_CARD, (m) => {
      const digits = m.replace(/\D/g, "");
      return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? "[card number]" : m;
    })
    .replace(INLINE_LONG, (m) => (UUID.test(m) || OBJECT_ID.test(m) || !TOKEN_LIKE.test(m) ? m : "[token]"));
}

/** A text that may span lines (a mail): paragraphs kept, control characters gone, secrets hidden, bounded. */
function multiline(value, max) {
  if (value === undefined || value === null) return undefined;
  const text = inlineScrub(
    String(value)
      .slice(0, 20000) // a mail text is kept to a few KB: cut before anything scans it
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]+/g, " ")
      .replace(SEPARATORS, " "),
  )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text ? text.slice(0, max) : undefined;
}

/** A bounded one-line text with secrets replaced, for a message that may echo what a person sent (an error, an answer). */
function cleanSecret(value, max) {
  const c = clean(value, max * 3);
  if (c === undefined) return undefined;
  const out = scrubString(c, max);
  return out.length > max ? out.slice(0, max) : out;
}

/** A string value made safe: secrets replaced (whole or inside a sentence), then cleaned and bounded. */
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
  const one = inlineScrub(String(value)).replace(CONTROL_CHARS, " ").replace(SEPARATORS, " ").replace(/ {2,}/g, " ").trim();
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

// A string that is itself JSON (a double-encoded body: {"note":"{\\"password\\":\\"x\\"}"}) is read and scrubbed like the object it holds.
function jsonString(value, o, depth, seen) {
  if (value.length > 4096 || depth >= o.maxDepth) return undefined;
  const s = value.trim();
  const first = s[0];
  const last = s[s.length - 1];
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return undefined;
  try {
    const parsed = JSON.parse(s);
    if (!parsed || typeof parsed !== "object") return undefined;
    const out = JSON.stringify(walk(parsed, o, depth + 1, seen));
    return out.length > o.maxString ? `${out.slice(0, o.maxString)}…` : out;
  } catch {
    return undefined;
  }
}

function walk(value, o, depth, seen) {
  if (value === null) return null;
  const t = typeof value;
  if (t === "string") {
    const json = jsonString(value, o, depth, seen);
    return json !== undefined ? json : scrubString(value, o.maxString);
  }
  if (t === "number") {
    if (!Number.isFinite(value)) return null;
    // a card number sent as a number (15 digits or more)
    return Number.isInteger(value) && value >= 1e14 && value < 1e19 && luhn(String(value)) ? "[card number]" : value;
  }
  if (t === "boolean") return value;
  if (t === "bigint") return scrubString(String(value), o.maxString);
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
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return "[unreadable]"; // a Proxy or an exotic object that refuses to be listed
    }
    const out = {};
    let kept = 0;
    for (const rawKey of keys) {
      if (UNSAFE_KEYS.has(rawKey)) continue;
      if (kept >= o.maxKeys) break;
      let v;
      try {
        v = value[rawKey];
      } catch {
        v = "[unreadable]"; // a getter that throws
      }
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
        let cardKeys = [];
        try {
          cardKeys = Object.keys(v);
        } catch {
          /* unreadable: nothing is kept */
        }
        for (const ck of cardKeys) {
          if (UNSAFE_KEYS.has(ck)) continue;
          let cv;
          try {
            cv = v[ck];
          } catch {
            cv = undefined;
          }
          next[safeKey(ck)] = o.cardOnly.allow.has(ck.toLowerCase()) ? walk(cv, o, depth + 2, seen) : HIDDEN;
        }
      }
      if (next === undefined) next = isSecretKey(rawKey, o) ? HIDDEN : walk(v, o, depth + 1, seen);
      if (next === undefined) continue;
      out[safeKey(rawKey)] = next;
      kept += 1;
    }
    if (keys.length > o.maxKeys) out["…"] = `${keys.length - o.maxKeys} more keys`;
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
// (calendarsync: an iCal feed URL is a capability link, whoever holds it can read the host's calendar)
const SENSITIVE_ROUTE = /(login|logout|register|signin|signup|otp|password|reset|forgot|verify|kyc|bank|payout|payment|razorpay|token|auth|card|upi|account|pan|aadhaar|identity|secret|credential|webhook|calendarsync)/i;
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
    keep: new Set(["ifsc", "upi_transaction_id", "bank_transaction_id", "fund_account", "bank_account"]),
    cardOnly: { parent: "card", allow: new Set(["id", "entity", "last4", "network", "type", "issuer", "international", "emi", "sub_type"]) },
  });
  return cappedJson(out, 9000);
}

// --- paths, links and headers --------------------------------------------------
/** A URL path as it was asked for (ids kept), with no query string and no value that is a person's address or a secret. */
function realPath(url) {
  const path = String(url || "").slice(0, 2048).split("?")[0].split("#")[0]; // a path is cut before anything scans it
  const out = clean(
    path
      .split("/")
      .map((seg) => {
        if (seg.length > 200) return ":long";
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
    } else if ((HEADER_KEEP.has(k) || /^x-(app|client)-[a-z0-9-]{1,30}$/.test(k)) && !isSecretKey(k)) {
      const c = clean(scrubString(String(Array.isArray(v) ? v.join(", ") : v), 150), 150); // a value cannot carry a token either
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
  cleanSecret,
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
