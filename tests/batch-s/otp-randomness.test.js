// Sign-in and registration codes must come from the operating system's CSPRNG
// (crypto.randomInt), never from Math.random: a guessable generator turns a
// 6-digit code into one an attacker can predict after seeing a few of them.
// Registration used Math.random until 2026-12-06 (the login and admin codes
// already used crypto).
const test = require("node:test");
const assert = require("node:assert/strict");

function withoutMathRandom(fn) {
  const real = Math.random;
  Math.random = () => {
    throw new Error("Math.random must not be used for a sign-in code");
  };
  try {
    return fn();
  } finally {
    Math.random = real;
  }
}

const generators = {
  "registration codes (utils/otpUtils.js)": () => require("../../utils/otpUtils").generateOTP,
  "login and admin codes (utils/loginOtpUtils.js)": () => require("../../utils/loginOtpUtils").generateOTP,
  "guest login codes (utils/sendOtpUtils.js)": () => require("../../utils/sendOtpUtils").generateOtp,
};

for (const [name, get] of Object.entries(generators)) {
  test(`${name}: a 6-digit code that never touches Math.random`, () => {
    const generate = get();
    const codes = withoutMathRandom(() => Array.from({ length: 3000 }, () => generate()));
    for (const code of codes) assert.match(code, /^[1-9]\d{5}$/, `"${code}" is a 6-digit number from 100000 to 999999`);
    assert.ok(new Set(codes).size > 2500, "the codes are not repeating");
    const leading = new Set(codes.map((c) => c[0]));
    assert.equal(leading.size, 9, "every leading digit 1 to 9 appears");
  });
}
