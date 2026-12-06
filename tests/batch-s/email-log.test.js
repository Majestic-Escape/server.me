// Every mail goes through utils/sendEmail.js deliver(): the platform email
// switch (services/emailControl.js) decides, Brevo is called with a timeout,
// and one row per attempt lands in the email log (models/EmailLog.js): who it went to,
// from whom, what it was (template, the values filled in, or the text of a server-built
// notification), what Brevo answered and which call caused it. Never a sign-in code, a
// token or an attachment's bytes. Brevo itself is stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const h = require("./setup");

const EmailLog = () => require("../../models/EmailLog");
const opsLog = () => require("../../services/opsLog");
const mail = () => require("../../utils/sendEmail");

const BREVO = "https://api.brevo.com/v3/smtp/email";
const calls = [];
let mode = "ok"; // ok | fail400 | timeout
let failMessage = "Template not found";
const realPost = axios.post;
let ADMIN_TOKEN;

function installBrevo() {
  axios.post = async (url, payload, cfg) => {
    assert.equal(url, BREVO, "mail goes to the Brevo transactional endpoint only");
    calls.push({ payload, cfg });
    if (mode === "fail400") {
      const e = new Error("Request failed with status code 400");
      e.response = { status: 400, data: { code: "invalid_parameter", message: failMessage } };
      throw e;
    }
    if (mode === "timeout") throw new Error("timeout of 15000ms exceeded");
    return { status: 201, data: { messageId: `<m${calls.length}@brevo>` } };
  };
}

const rows = async () => {
  await opsLog().flush();
  return EmailLog().find().sort({ at: 1, _id: 1 }).lean();
};
const setSwitch = async (body) => assert.equal((await h.api("PATCH", "/admin/email-control", { token: ADMIN_TOKEN, body })).status, 200);
async function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test.before(async () => {
  await h.start();
  ADMIN_TOKEN = h.adminToken(await h.makeAdmin());
  installBrevo();
  Object.assign(process.env, { BREVO_API_KEY: "test-brevo-key", LOGIN_OTP_TEMPLATE_ID: "10", REGISTRATION_OTP_TEMPLATE_ID: "11", WELCOME_MAIL_TEMPLATE_ID: "2", OFFER_MAIL_TEMPLATE_ID: "3" });
  delete process.env.EMAIL_DISABLED; // the real Brevo path (stubbed above); the seam has its own test
});
test.after(async () => {
  axios.post = realPost;
  await h.stop();
});
test.beforeEach(async () => {
  calls.length = 0;
  mode = "ok";
  failMessage = "Template not found";
  await opsLog().flush(); // the last mail of the previous test is written without being awaited: let it land before the log is emptied
  await EmailLog().deleteMany({});
  await require("../../models/SiteSetting").collection.deleteMany({ _id: "email_control" });
  require("../../services/emailControl").__resetCache();
});

test("a template mail is sent once and logged as sent: recipient, sender, template, the values filled in, provider id; never a code or an attachment's bytes", async () => {
  const out = await mail().sendEmail("Guest@Gmail.com", 8, { firstName: "Asha", otp: "123456", guestName: "Asha Kulkarni" }, [{ name: "invoice.pdf", content: "QUJDREVGRw==", type: "application/pdf" }]);
  assert.deepEqual(out, { messageId: "<m1@brevo>" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cfg.headers["api-key"], "test-brevo-key");
  assert.ok(calls[0].cfg.timeout > 0 && calls[0].cfg.timeout <= 30000, "every mail request has a timeout");
  const [row] = await rows();
  assert.equal(row.to, "guest@gmail.com");
  assert.equal(row.kind, "template");
  assert.equal(row.templateId, 8);
  assert.equal(row.status, "sent");
  assert.equal(row.messageId, "<m1@brevo>");
  assert.equal(row.httpStatus, 201);
  assert.equal(row.attachments, 1);
  assert.ok(row.at instanceof Date && row.ms >= 0);
  assert.equal(row.from, "Majestic Escape <notify@majesticescape.in>");
  assert.equal(row.params.firstName, "Asha");
  assert.equal(row.params.guestName, "Asha Kulkarni");
  assert.equal(row.params.otp, "[hidden]", "a code passed as a parameter is hidden whatever the kind");
  assert.equal(row.trigger, undefined, "no request caused this one (a background job or a script)");
  const text = JSON.stringify(row);
  for (const secret of ["123456", "QUJDREVGRw"]) assert.ok(!text.includes(secret), `the log row must not hold "${secret}"`);
});

test("a template mail's values keep their meaning but not their secrets: a signed link loses its token", async () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJib29raW5nSWQiOiI2NGIwMDAwMDAwMDAwMDAwMDAwMDAwMDMifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
  await mail().sendEmail("guest@gmail.com", 8, { userUrl: `https://www.majesticescape.in/rating?token=${jwt}&booking=64b000000000000000000003`, checkIn: "2026-12-20", total: 15000 });
  const [row] = await rows();
  assert.equal(row.params.userUrl, "https://www.majesticescape.in/rating?token=[hidden]&booking=64b000000000000000000003");
  assert.equal(row.params.checkIn, "2026-12-20");
  assert.equal(row.params.total, 15000);
  assert.ok(!JSON.stringify(row).includes("eyJhbGci"));
});

test("a failed send is logged as failed with the provider's reason and still throws the caller's error", async () => {
  mode = "fail400";
  await assert.rejects(mail().sendEmail("guest@gmail.com", 8, {}), /^Error: Failed to send email: Template not found$/);
  mode = "timeout";
  await assert.rejects(mail().sendHostNotification("host@gmail.com", "H", "text", { subject: "S" }), /Failed to send email: timeout of 15000ms exceeded/);
  const [a, b] = await rows();
  assert.equal(a.status, "failed");
  assert.equal(a.httpStatus, 400);
  assert.equal(a.error, "Template not found");
  assert.equal(a.errorCode, "invalid_parameter", "Brevo's own code for what was wrong");
  assert.equal(b.status, "failed");
  assert.equal(b.httpStatus, undefined);
  assert.match(b.error, /timeout of 15000ms/);
});

test("a server-built notification is logged with its subject and its text, line breaks kept", async () => {
  await mail().sendHostNotification("host@gmail.com", "Hana", "Your payout of Rs 4,200 is on the way", { subject: "Payout update", tag: "Action needed" });
  const [row] = await rows();
  assert.equal(row.kind, "notification");
  assert.equal(row.subject, "Payout update");
  assert.equal(row.templateId, undefined);
  assert.equal(row.status, "sent");
  assert.match(row.text, /Hana/);
  assert.match(row.text, /Your payout of Rs 4,200 is on the way/);
  assert.ok(row.text.length <= 2000);
  assert.equal(row.params, undefined, "a notification has a text, not template values");
});

test("a notification text keeps its paragraphs, loses control characters and any token in a link", async () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJib29raW5nSWQiOiI2NGIwMDAwMDAwMDAwMDAwMDAwMDAwMDMifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
  await mail().sendHostNotification("host@gmail.com", "Hana", `First paragraph\n\nSecond\u0000 paragraph ${"z".repeat(4000)}`, { subject: "S", ctaUrl: `https://www.majesticescape.in/host/dashboard?token=${jwt}`, ctaLabel: "Open" });
  const [row] = await rows();
  assert.match(row.text, /First paragraph\n\nSecond paragraph/);
  assert.ok(!row.text.includes("\u0000") && row.text.length <= 2000);
  assert.ok(!JSON.stringify(row).includes("eyJhbGci"));
});

test("sign-in codes: the mail carries the code, the log never does; admin codes are their own kind", async () => {
  const { sendOTP } = require("../../utils/loginOtpUtils");
  const { sendAdminLoginOtp, sendAdminOTPEmail } = require("../../utils/loginOtpUtils");
  const { sendOTP: sendRegistrationOTP } = require("../../utils/otpUtils");
  await sendOTP("user@gmail.com", "654321", "U");
  await sendAdminLoginOtp("admin@gmail.com", "654322", "A");
  await sendAdminOTPEmail("admin@gmail.com", "A", "654323"); // (recipient, firstName, otp)
  await sendRegistrationOTP("new@gmail.com", "654324", "N");
  assert.deepEqual(calls.map((c) => c.payload.params.otp), ["654321", "654322", "654323", "654324"], "the mails carry the codes");
  assert.deepEqual(calls.map((c) => c.payload.templateId), [10, 10, 10, 11]);
  const all = await rows();
  assert.deepEqual(all.map((r) => r.kind), ["code", "admin_code", "admin_code", "code"]);
  assert.deepEqual(all.map((r) => r.status), ["sent", "sent", "sent", "sent"]);
  for (const code of ["654321", "654322", "654323", "654324"]) assert.ok(!JSON.stringify(all).includes(code), `the log must not hold ${code}`);
  assert.ok(all.every((r) => r.params === undefined && r.text === undefined), "a sign-in code mail keeps no values at all");
});

test("a reserved test address never reaches Brevo and is logged as skipped", async () => {
  await mail().sendEmail("h@test.invalid", 3, {});
  await mail().sendHostNotification("h@test.invalid", "H", "msg");
  assert.equal(calls.length, 0);
  const all = await rows();
  assert.deepEqual(all.map((r) => [r.status, r.reason]), [["skipped", "test_address"], ["skipped", "test_address"]]);
});

test("emails off, sign-in codes kept: mail and notifications are blocked (not queued), codes still go, admin codes always", async () => {
  await setSwitch({ enabled: false });
  const out = await mail().sendEmail("guest@gmail.com", 8, {});
  assert.deepEqual(out, { skipped: true, reason: "emails_off", recipientEmail: "guest@gmail.com" });
  assert.deepEqual(await mail().sendHostNotification("host@gmail.com", "H", "msg"), { skipped: true, reason: "emails_off", recipientEmail: "host@gmail.com" });
  assert.equal(calls.length, 0, "nothing reached Brevo");
  const { sendOTP, sendAdminLoginOtp } = require("../../utils/loginOtpUtils");
  await sendOTP("user@gmail.com", "111111", "U");
  await sendAdminLoginOtp("admin@gmail.com", "222222", "A");
  assert.equal(calls.length, 2);
  const all = await rows();
  assert.deepEqual(all.map((r) => [r.kind, r.status, r.reason || null]), [["template", "blocked", "emails_off"], ["notification", "blocked", "emails_off"], ["code", "sent", null], ["admin_code", "sent", null]]);

  await setSwitch({ enabled: true });
  assert.equal(calls.length, 2, "switching back on releases nothing that was blocked");
  await mail().sendEmail("guest@gmail.com", 8, {});
  assert.equal(calls.length, 3);
});

test("emails off and codes not kept: a guest or host code is refused with EMAIL_PAUSED, an admin code still goes", async () => {
  await setSwitch({ enabled: false, keepSignInCodes: false });
  const { sendOTP, sendAdminLoginOtp } = require("../../utils/loginOtpUtils");
  await assert.rejects(sendOTP("user@gmail.com", "333333", "U"), (err) => err.code === "EMAIL_PAUSED" && err.name === "EmailPausedError");
  await assert.rejects(require("../../utils/otpUtils").sendOTP("new@gmail.com", "333334", "N"), (err) => err.code === "EMAIL_PAUSED");
  assert.equal(calls.length, 0);
  await sendAdminLoginOtp("admin@gmail.com", "444444", "A");
  assert.equal(calls.length, 1, "an admin can always sign in to switch emails back on");
  const all = await rows();
  assert.deepEqual(all.map((r) => [r.kind, r.status, r.reason || null]), [["code", "blocked", "codes_off"], ["code", "blocked", "codes_off"], ["admin_code", "sent", null]]);
  assert.ok(!JSON.stringify(all).includes("333333"));
});

test("the test seam still records mail, still obeys the switch, and is logged as sent by the test provider", async () => {
  await withEnv({ EMAIL_DISABLED: "1" }, async () => {
    mail().sendEmail.sent = [];
    await mail().sendEmail("guest@gmail.com", 8, { a: 1 });
    await setSwitch({ enabled: false });
    await mail().sendEmail("guest@gmail.com", 9, { a: 2 });
    assert.deepEqual(mail().sendEmail.sent.map((m) => m.templateId), [8], "a blocked mail is not recorded");
    assert.equal(calls.length, 0, "the seam never calls Brevo");
    const all = await rows();
    assert.deepEqual(all.map((r) => [r.status, r.provider || null, r.reason || null]), [["sent", "test", null], ["blocked", null, "emails_off"]]);
  });
});

test("the welcome mail and the offer mail are two mails, both gated and both logged", async () => {
  const { sendWelcomeMail } = require("../../utils/sendWelcomeMail");
  await withEnv({ HOST_COMMISSION_OFFER: "true" }, async () => {
    await sendWelcomeMail("new@gmail.com", "New");
    assert.deepEqual(calls.map((c) => c.payload.templateId), [2, 3]);
    await setSwitch({ enabled: false });
    await sendWelcomeMail("new@gmail.com", "New");
    assert.equal(calls.length, 2);
  });
  assert.deepEqual((await rows()).map((r) => r.status), ["sent", "sent", "blocked", "blocked"]);
});

test("a failing log write never fails the mail", async () => {
  const coll = EmailLog().collection;
  const real = coll.insertOne;
  coll.insertOne = async () => {
    throw new Error("disk full");
  };
  try {
    assert.deepEqual(await mail().sendEmail("guest@gmail.com", 8, {}), { messageId: "<m1@brevo>" });
    await opsLog().flush();
  } finally {
    coll.insertOne = real;
  }
  assert.equal(calls.length, 1);
});

test("fields are bounded and cleaned: a long or hostile subject and error cannot bloat or forge a row", async () => {
  mode = "fail400";
  failMessage = `Provider said\r\nForged: line\u0000${"y".repeat(5000)}`;
  const hostile = `Line1\r\nInjected: header\u0000${"x".repeat(5000)}`;
  await assert.rejects(mail().sendHostNotification("host@gmail.com", "H", "m", { subject: hostile }));
  const [row] = await rows();
  assert.ok(row.subject.length <= 150 && !/[\r\n\u0000]/.test(row.subject));
  assert.ok(row.error.length <= 300 && !/[\r\n\u0000]/.test(row.error));
  assert.match(row.error, /^Provider said/);
});

test("a mail says which call caused it: the request id, the route, who made the call", async () => {
  const requestContext = require("../../services/requestContext");
  const req = { method: "POST", originalUrl: "/api/v1/booking/64b000000000000000000003/cancel", baseUrl: "/api/v1/booking", route: { path: "/:id/cancel" }, actor: { kind: "admin", id: "64b0000000000000000000aa" } };
  await requestContext.run({ rid: "abcdef0123456789", req }, () => mail().sendEmail("guest@gmail.com", 8, { a: 1 }));
  const [row] = await rows();
  assert.equal(row.rid, "abcdef0123456789");
  assert.deepEqual(row.trigger, { method: "POST", route: "/api/v1/booking/:id/cancel", actorKind: "admin", actorId: "64b0000000000000000000aa" });
});

test("a sign-in code mail found through the real route points back at the request that asked for it", async () => {
  Object.assign(process.env, { REQUEST_LOG: "on", REQUEST_LOG_SAMPLE: "1" });
  opsLog().__resetConfig();
  try {
    const user = await h.makeUser({ email: "mail-trigger@gmail.com", isVerified: true });
    const res = await fetch(`${h.baseUrl()}/login/request-otp`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" }, body: JSON.stringify({ email: user.email }) });
    const rid = res.headers.get("x-request-id");
    assert.match(rid, /^[0-9a-f]{16}$/);
    const mails = (await rows()).filter((r) => r.to === user.email.toLowerCase());
    assert.equal(mails.length, 1);
    assert.equal(mails[0].rid, rid);
    assert.equal(mails[0].trigger.route, "/api/v1/login/request-otp");
    assert.equal(mails[0].trigger.method, "POST");
    assert.equal(mails[0].trigger.actorKind, "anonymous");
  } finally {
    process.env.REQUEST_LOG = "off";
    opsLog().__resetConfig();
  }
});

test("a provider error that echoes a secret never keeps it", async () => {
  opsLog().logEmail({ to: "a@gmail.com", kind: "template", status: "failed", error: "Invalid key Bearer abcdef1234567890XYZ for card 4111 1111 1111 1111" });
  const [row] = await rows();
  assert.equal(row.error, "Invalid key Bearer [token] for card [card number]");
});
