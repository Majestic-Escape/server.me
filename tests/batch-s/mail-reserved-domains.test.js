// Mail to reserved test domains must never reach Brevo: staging shares the
// production key and 303 such mails used up the daily quota on 2026-11-28.
const test = require("node:test");
const assert = require("node:assert");
const axios = require("axios");

delete process.env.EMAIL_DISABLED;
const { isUndeliverable, sendEmail, sendHostNotification } = require("../../utils/sendEmail");
const { sendOTP } = require("../../utils/loginOtpUtils");

test("reserved domains are recognised, real ones are not", () => {
  for (const e of ["a9stg-mx0ozwl6-hosta9@test.invalid", "x@foo.test", "x@example.com", "x@EXAMPLE.org", "x@localhost", "x@a.example"])
    assert.equal(isUndeliverable(e), true, e);
  for (const e of ["nykshriraj4nov@gmail.com", "x@contest.com", "x@latest.in", "x@myexample.com", "x@example.co", "", null])
    assert.equal(isUndeliverable(e), false, String(e));
});

test("senders skip Brevo for reserved domains and still call it for real addresses", async () => {
  const calls = [];
  const real = axios.post;
  axios.post = async (url, body) => { calls.push(body.to[0].email); return { data: { messageId: "m1" } }; };
  try {
    await sendEmail("h@test.invalid", 3, {});
    await sendHostNotification("h@test.invalid", "H", "msg");
    await sendOTP("h@test.invalid", "123456", "H");
    assert.deepEqual(calls, []);
    await sendHostNotification("host@gmail.com", "H", "msg");
    await sendOTP("host@gmail.com", "123456", "H");
    assert.deepEqual(calls, ["host@gmail.com", "host@gmail.com"]);
  } finally {
    axios.post = real;
  }
});
