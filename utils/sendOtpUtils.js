// emailUtils.js: the guest login code mail. Sent by utils/sendEmail.js
// deliver() (platform email switch, timeout, email log).
const { deliver, DEFAULT_SENDER } = require("./sendEmail");

// Unpredictable (crypto): Math.random is guessable from a few outputs.
exports.generateOtp = () => {
  return require("crypto").randomInt(100000, 1000000).toString();
};

exports.sendGuestLoginOtpEmail = async (email, name, otp) => {
  return deliver({
    to: email,
    kind: "code",
    subject: "Your OTP Code",
    payload: {
      to: [{ email, name }],
      sender: DEFAULT_SENDER,
      subject: "Your OTP Code",
      htmlContent: `<p>Hi ${name},</p><p>Your OTP code is <strong>${otp}</strong>. It will expire in 5 minutes.</p>`,
    },
    errorPrefix: "Failed to send OTP email",
  });
};
