// Every mail goes through utils/sendEmail.js deliver(): the platform email
// switch (services/emailControl.js) decides, Brevo is called with a timeout,
// and one row per attempt lands in the email log (models/EmailLog.js) without
// the text, the params or any sign-in code. Brevo itself is stubbed.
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
      e.response = { status: 400, data: { message: failMessage } };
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
  await EmailLog().deleteMany({});
  await require("../../models/SiteSetting").collection.deleteMany({ _id: "email_control" });
  require("../../services/emailControl").__resetCache();
});

test("a template mail is sent once and logged as sent: recipient, template, provider id; never the params or an attachment", async () => {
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
  const text = JSON.stringify(row);
  for (const secret of ["Asha", "123456", "Kulkarni", "QUJDREVGRw"]) assert.ok(!text.includes(secret), `the log row must not hold "${secret}"`);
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
  assert.equal(b.status, "failed");
  assert.equal(b.httpStatus, undefined);
  assert.match(b.error, /timeout of 15000ms/);
});

test("a server-built notification is logged with its subject, not its text", async () => {
  await mail().sendHostNotification("host@gmail.com", "Hana", "Your payout of Rs 4,200 is on the way", { subject: "Payout update", tag: "Action needed" });
  const [row] = await rows();
  assert.equal(row.kind, "notification");
  assert.equal(row.subject, "Payout update");
  assert.equal(row.templateId, undefined);
  assert.equal(row.status, "sent");
  assert.ok(!JSON.stringify(row).includes("4,200"));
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
