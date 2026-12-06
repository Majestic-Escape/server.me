// What a log row may hold about a request, a mail or a webhook (services/logCapture.js).
// The admin logs show everything an admin needs (what was asked, where from, how, by whom);
// this file is the other half of that promise: no secret ever reaches a row, whatever the key
// is called, and no value can make a row large. Pure functions: no database, no server.
const test = require("node:test");
const assert = require("node:assert/strict");

const cap = () => require("../../services/logCapture");
const HIDDEN = "[hidden]";
const OID = "64b000000000000000000003";
const UUID = "123e4567-e89b-12d3-a456-426614174000";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiI2NGIwMDAwMDAwMDAwMDAwMDAwMDAwMDMifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
const text = (v) => JSON.stringify(v);

test("scrub hides a secret under any key that names one, at any depth, and keeps ordinary data", () => {
  const out = cap().scrub({
    firstName: "Asha",
    email: "asha@example.com",
    phone: "9876543210",
    guests: 3,
    amount: 15000,
    password: "hunter2",
    newPassword: "hunter3",
    otp: "123456",
    code: "654321",
    token: "abc",
    refreshToken: "def",
    accessToken: "ghi",
    Authorization: "Bearer xyz",
    cookie: "sid=1",
    cvv: "123",
    cardNumber: "4111 1111 1111 1111",
    panNumber: "ABCDE1234F",
    aadhaarNumber: "123412341234",
    accountNumber: "50100234567890",
    ifsc: "HDFC0001234",
    razorpay_signature: "deadbeef",
    nested: { deep: { secret: "s3", clientSecret: "s4", apiKey: "k", note: "ok" } },
    list: [{ pin: "1234", city: "Goa" }],
    postalCode: "403509",
    countryCode: "IN",
    couponCode: "FEST10",
  });
  assert.equal(out.firstName, "Asha");
  assert.equal(out.email, "asha@example.com");
  assert.equal(out.phone, "9876543210");
  assert.equal(out.guests, 3);
  assert.equal(out.amount, 15000);
  for (const k of ["password", "newPassword", "otp", "code", "token", "refreshToken", "accessToken", "Authorization", "cookie", "cvv", "cardNumber", "panNumber", "aadhaarNumber", "accountNumber", "ifsc", "razorpay_signature"]) {
    assert.equal(out[k], HIDDEN, `${k} must be hidden`);
  }
  assert.deepEqual(out.nested, { deep: { secret: HIDDEN, clientSecret: HIDDEN, apiKey: HIDDEN, note: "ok" } });
  assert.deepEqual(out.list, [{ pin: HIDDEN, city: "Goa" }]);
  assert.equal(out.postalCode, "403509", "a postal code is not a secret");
  assert.equal(out.countryCode, "IN");
  assert.equal(out.couponCode, "FEST10");
});

test("scrub hides a secret-looking VALUE under an innocent key; ids and slugs stay readable", () => {
  const out = cap().scrub({
    a: JWT,
    b: "Bearer abcdefghijklmnop",
    c: "4111111111111111",
    d: "4111 1111 1111 1111",
    e: "a".repeat(20) + "9".repeat(20) + "Zz",
    f: "data:image/png;base64," + "A".repeat(5000),
    keep1: OID,
    keep2: UUID,
    keep3: "goa-north-beach-villas",
    keep4: "order_N8hXabc123",
    keep5: "2026-12-06T10:30:00.000Z",
    keep6: "1234567890123456", // 16 digits that fail the card checksum: an order number, not a card
  });
  assert.equal(out.a, "[token]");
  assert.equal(out.b, "[token]");
  assert.equal(out.c, "[card number]");
  assert.equal(out.d, "[card number]");
  assert.equal(out.e, "[token]");
  assert.match(out.f, /^\[data: image\/png, ~\d+ KB\]$/);
  assert.equal(out.keep1, OID);
  assert.equal(out.keep2, UUID);
  assert.equal(out.keep3, "goa-north-beach-villas");
  assert.equal(out.keep4, "order_N8hXabc123");
  assert.equal(out.keep5, "2026-12-06T10:30:00.000Z");
  assert.equal(out.keep6, "1234567890123456");
});

test("scrub keeps a row small: long strings, long arrays, wide objects and deep nesting are cut", () => {
  const { scrub } = cap();
  const long = scrub({ s: "x".repeat(5000) });
  assert.ok(long.s.length <= 301 && long.s.endsWith("…"));
  const arr = scrub({ a: Array.from({ length: 100 }, (_, i) => i) });
  assert.equal(arr.a.length, 21);
  assert.equal(arr.a[20], "…+80 more");
  const wide = scrub(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i])));
  assert.equal(Object.keys(wide).length, 41);
  assert.equal(wide["…"], "60 more keys");
  let deep = { v: 1 };
  for (let i = 0; i < 20; i++) deep = { d: deep };
  assert.ok(text(scrub(deep)).includes('"[too deep]"'));
});

test("scrub is safe on hostile or odd values: prototype keys, non-JSON types, cycles", () => {
  const { scrub } = cap();
  const hostile = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":1},"ok":1}');
  const out = scrub(hostile);
  assert.equal(out.constructor, Object, "no own constructor key was copied");
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.keys(out), ["ok"]);
  const odd = scrub({ d: new Date("2026-12-06T10:00:00Z"), b: Buffer.from("abcd"), f: () => 1, s: Symbol("x"), n: null, u: undefined, big: 10n, nan: NaN, inf: Infinity });
  assert.equal(odd.d, "2026-12-06T10:00:00.000Z");
  assert.equal(odd.b, "[4 bytes]");
  assert.equal(odd.f, undefined);
  assert.equal(odd.s, undefined);
  assert.equal(odd.n, null);
  assert.equal(odd.big, "10");
  assert.equal(odd.nan, null);
  assert.equal(odd.inf, null);
  const cycle = { a: 1 };
  cycle.self = cycle;
  assert.doesNotThrow(() => scrub(cycle));
  assert.equal(scrub(undefined), undefined);
  assert.equal(scrub("x\u0000y\r\nz"), "x y z", "control characters cannot forge a line");
});

test("scrubQuery hides secret parameters, keeps paging and search, and is bounded", () => {
  const { scrubQuery } = cap();
  const out = scrubQuery({ page: "2", sort: "-at", q: "villa goa", token: "abc", signature: "s", "X-Amz-Signature": "t", key: "k", otp: "1", code: "2", status: ["a", "b"] });
  assert.deepEqual(out, { page: "2", sort: "-at", q: "villa goa", token: HIDDEN, signature: HIDDEN, "X-Amz-Signature": HIDDEN, key: HIDDEN, otp: HIDDEN, code: HIDDEN, status: ["a", "b"] });
  const many = scrubQuery(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`p${i}`, "v"])));
  assert.equal(Object.keys(many).length, 21);
  assert.equal(scrubQuery({}), undefined, "an empty query is not stored");
  assert.equal(scrubQuery(undefined), undefined);
  assert.equal(scrubQuery({ "$ne": "x" })._ne, "x", "a hostile operator key is only text, and never a field name that starts with a dollar sign");
});

test("scrubBody keeps an ordinary body, and on a sign-in, payment, KYC or bank route keeps only a short allow-list", () => {
  const { scrubBody } = cap();
  const body = { email: "asha@example.com", otp: "123456", firstName: "Asha", accountNumber: "5010", ifsc: "HDFC0001234", note: "call me", bookingId: OID, amount: 100 };
  const plain = scrubBody(body, "/api/v1/booking/:id/notes");
  assert.equal(plain.body.note, "call me");
  assert.equal(plain.body.otp, HIDDEN);
  assert.equal(plain.hidden, undefined);
  for (const route of ["/api/v1/login/verify-otp", "/api/v1/register/request-otp", "/api/v1/kyc/submit", "/api/v1/payment/verify", "/api/v1/host/bank-details", "/api/v1/paymentforpayout/payout/update", "/api/v1/admin/login"]) {
    const s = scrubBody(body, route);
    assert.equal(s.hidden, true, `${route} is a sensitive route`);
    assert.equal(s.body.email, "asha@example.com", `${route} keeps the email`);
    assert.equal(s.body.bookingId, OID);
    assert.equal(s.body.otp, HIDDEN);
    assert.equal(s.body.note, HIDDEN, `${route} keeps no free text`);
    assert.equal(s.body.accountNumber, HIDDEN);
  }
  assert.deepEqual(scrubBody("plain text", "/x").body, { _type: "string", length: 10 });
  assert.deepEqual(scrubBody(Buffer.from("abc"), "/x").body, { _type: "bytes", length: 3 });
  assert.equal(scrubBody(undefined, "/x"), undefined);
  assert.equal(scrubBody({}, "/x"), undefined, "an empty body is not stored");
  assert.equal(scrubBody([], "/x"), undefined);
});

test("cappedJson leaves a small value alone and replaces a large one by a short preview", () => {
  const { cappedJson } = cap();
  assert.deepEqual(cappedJson({ a: 1 }, 100), { a: 1 });
  const big = cappedJson({ a: "x".repeat(300), b: "y".repeat(300), c: "z".repeat(300) }, 400);
  assert.equal(big._truncated, true);
  assert.ok(big.size > 400);
  assert.ok(text(big).length <= 600);
  assert.ok(typeof big.preview === "string" && big.preview.length <= 300);
});

test("realPath keeps ids and readable slugs, hides emails, tokens and JWTs, drops the query string and is bounded", () => {
  const { realPath } = cap();
  assert.equal(realPath(`/api/v1/booking/${OID}/cancel?token=SECRET&x=1`), `/api/v1/booking/${OID}/cancel`);
  assert.equal(realPath(`/api/v1/x/${UUID}/y`), `/api/v1/x/${UUID}/y`);
  assert.equal(realPath("/api/v1/places/goa-north-beach-villas"), "/api/v1/places/goa-north-beach-villas");
  assert.equal(realPath("/api/v1/user/someone@example.com"), "/api/v1/user/:email");
  assert.equal(realPath("/api/v1/verify/aGVsbG8gd29ybGQgdGhpcyBpcyBhIHRva2Vu"), "/api/v1/verify/:token");
  assert.equal(realPath(`/api/v1/verify/${JWT}`), "/api/v1/verify/:long");
  assert.equal(realPath("/wp-login.php\r\nInjected: 1"), "/wp-login.php Injected: 1");
  assert.ok(realPath(`/${"a/".repeat(400)}`).length <= 300);
  assert.equal(realPath(undefined), "/");
});

test("refererPath keeps the page, never its query string or fragment, and refuses what is not a URL", () => {
  const { refererPath } = cap();
  assert.equal(refererPath("https://www.majesticescape.in/stay/abc?token=SECRET#x"), "https://www.majesticescape.in/stay/abc");
  assert.equal(refererPath("not a url"), undefined);
  assert.equal(refererPath(undefined), undefined);
  assert.ok(refererPath(`https://a.example/${"p".repeat(1000)}`).length <= 250);
});

test("mask helpers keep enough to recognise a value and never the whole of it", () => {
  const { maskEmail, maskPhone, maskVpa, maskAccount } = cap();
  assert.equal(maskEmail("asha.k@gmail.com"), "as***@gmail.com");
  assert.equal(maskEmail("a@x.com"), "a***@x.com");
  assert.equal(maskEmail("not an email"), HIDDEN);
  assert.equal(maskPhone("+919876543210"), "********3210");
  assert.equal(maskPhone("98765 43210"), "******3210");
  assert.equal(maskPhone("12"), HIDDEN);
  assert.equal(maskVpa("asha@okhdfcbank"), "as***@okhdfcbank");
  assert.equal(maskAccount("50100234567890"), "**********7890");
  assert.equal(maskAccount("123"), HIDDEN);
});

test("scrubWebhook keeps what an admin needs to reconcile a payment and masks the payer and the bank", () => {
  const { scrubWebhook } = cap();
  const payload = {
    entity: "event",
    event: "payment.captured",
    account_id: "acc_x",
    contains: ["payment"],
    created_at: 1765000000,
    payload: {
      payment: {
        entity: {
          id: "pay_1", order_id: "order_1", amount: 150000, currency: "INR", status: "captured", method: "upi", captured: true, fee: 3540, tax: 540,
          email: "guest.pii@example.com", contact: "+919876543210", vpa: "guest@okhdfcbank", bank: "HDFC", wallet: null,
          card: { id: "card_1", last4: "4242", network: "Visa", type: "credit", issuer: "HDFC", name: "Asha Kulkarni", number: "4111111111111111", cvv: "123", expiry_month: 12 },
          notes: { bookingId: OID, who: "Asha" },
          acquirer_data: { rrn: "1234567890", upi_transaction_id: "ABC123", auth_code: "999999" },
          description: "Stay at Villa",
        },
      },
      payout: { entity: { id: "pout_1", amount: 880000, status: "processed", utr: "UTR1", fund_account: { id: "fa_1", account_type: "bank_account", bank_account: { name: "Hana Host", ifsc: "HDFC0001234", account_number: "50100234567890", bank_name: "HDFC Bank" }, contact: { name: "Hana Host", email: "host.pii@example.com", contact: "9812345602" } } } },
    },
  };
  const out = scrubWebhook(payload);
  const p = out.payload.payment.entity;
  assert.equal(p.id, "pay_1");
  assert.equal(p.method, "upi");
  assert.equal(p.fee, 3540);
  assert.equal(p.email, "gu***@example.com");
  assert.equal(p.contact, "********3210");
  assert.equal(p.vpa, "gu***@okhdfcbank");
  assert.equal(p.card.last4, "4242");
  assert.equal(p.card.network, "Visa");
  assert.equal(p.card.number, HIDDEN);
  assert.equal(p.card.cvv, HIDDEN);
  assert.equal(p.card.expiry_month, HIDDEN);
  assert.equal(p.notes.bookingId, OID);
  assert.equal(p.acquirer_data.rrn, "1234567890");
  assert.equal(p.acquirer_data.auth_code, HIDDEN);
  const fa = out.payload.payout.entity.fund_account;
  assert.equal(fa.bank_account.account_number, "**********7890");
  assert.equal(fa.bank_account.ifsc, "HDFC0001234", "the IFSC names a bank branch, not a person");
  assert.equal(fa.bank_account.bank_name, "HDFC Bank");
  assert.equal(fa.contact.email, "ho***@example.com");
  assert.equal(fa.contact.contact, "******5602");
  for (const leak of ["guest.pii@example.com", "9876543210", "guest@okhdfcbank", "4111111111111111", "50100234567890", "host.pii@example.com", "9812345602"]) {
    assert.ok(!text(out).includes(leak), `${leak} must not reach the log`);
  }
});

test("headersOf keeps the headers that explain how a request arrived and never a credential", () => {
  const { headersOf } = cap();
  const h = headersOf({
    headers: {
      authorization: "Bearer secret",
      cookie: "sid=secret",
      "x-api-key": "secret",
      "x-razorpay-signature": "secret",
      "proxy-authorization": "secret",
      accept: "application/json",
      "accept-language": "en-IN,en;q=0.9",
      "content-type": "application/json",
      "content-length": "42",
      origin: "https://www.majesticescape.in",
      referer: "https://www.majesticescape.in/stay/abc?token=SECRET",
      "x-requested-with": "XMLHttpRequest",
      "x-app-version": "1.4.2",
      "x-forwarded-proto": "https",
      "cf-ipcountry": "IN",
      "cf-ray": "8abc123-BOM",
      "sec-fetch-site": "same-site",
      "x-unrelated": "dropped",
    },
  });
  assert.equal(h["accept-language"], "en-IN,en;q=0.9");
  assert.equal(h.origin, "https://www.majesticescape.in");
  assert.equal(h.referer, "https://www.majesticescape.in/stay/abc");
  assert.equal(h["x-app-version"], "1.4.2");
  assert.equal(h["cf-ipcountry"], "IN");
  assert.equal(h["sec-fetch-site"], "same-site");
  assert.equal(h["x-unrelated"], undefined);
  assert.ok(!/secret/i.test(text(h)), "no credential in the kept headers");
  for (const k of ["authorization", "cookie", "x-api-key", "x-razorpay-signature", "proxy-authorization"]) assert.equal(h[k], undefined);
  assert.equal(headersOf({ headers: {} }), undefined);
});

test("a link keeps its address but not the secret in it: a token parameter or a token in the path", () => {
  const out = cap().scrub({
    a: `https://www.majesticescape.in/rating?token=${JWT}&booking=${OID}`,
    b: `https://www.majesticescape.in/verify/${JWT}`,
    c: "https://bucket.s3.amazonaws.com/x.jpg?X-Amz-Signature=abc&X-Amz-Credential=cred&X-Amz-Date=20261206",
    d: "https://www.majesticescape.in/stay/goa-villa?guests=2",
  });
  assert.equal(out.a, `https://www.majesticescape.in/rating?token=[hidden]&booking=${OID}`);
  assert.equal(out.b, "https://www.majesticescape.in/verify/:long");
  assert.ok(out.c.includes("X-Amz-Signature=[hidden]") && out.c.includes("X-Amz-Credential=[hidden]") && out.c.includes("X-Amz-Date=20261206"), out.c);
  assert.equal(out.d, "https://www.majesticescape.in/stay/goa-villa?guests=2");
});

test("a huge string is cut before anything is copied or scanned: a 20 MB body costs a few milliseconds, not a few hundred megabytes", () => {
  const started = process.hrtime.bigint();
  const out = cap().scrub({ s: "word 7 ".repeat(2 * 1024 * 1024), image: "data:image/png;base64," + "A".repeat(20 * 1024 * 1024), plain: "y".repeat(30000) });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(out.s.length <= 301 && out.s.endsWith("…"), `cut to a few hundred characters (${out.s.length})`);
  assert.match(out.image, /^\[data: image\/png, ~\d+ KB\]$/);
  assert.ok(out.plain.length <= 301);
  assert.ok(ms < 300, `took ${ms} ms`);
});
