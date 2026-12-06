// utils/loginOtpUtils.js: login codes for guests, hosts and admins. The mail
// itself is sent by utils/sendEmail.js deliver() (platform email switch, timeout, email log).
require("dotenv").config();
const { deliver, DEFAULT_SENDER } = require("./sendEmail");

// kind "code" = a guest or host (the platform email switch may pause it);
// "admin_code" = an admin account's code, which the switch never blocks.
function sendCodeMail(recipientEmail, firstName, otp, kind) {
  const templateId = parseInt(process.env.LOGIN_OTP_TEMPLATE_ID);
  return deliver({
    to: recipientEmail,
    kind,
    templateId,
    payload: {
      sender: DEFAULT_SENDER,
      to: [{ email: recipientEmail }],
      templateId,
      params: {
        firstName: firstName,
        otp: otp,
      },
    },
    errorPrefix: "Failed to send OTP email",
  });
}

async function sendOTPEmail(recipientEmail, firstName, otp, { admin = false } = {}) {
  return sendCodeMail(recipientEmail, firstName, otp, admin ? "admin_code" : "code");
}

async function sendAdminOTPEmail(recipientEmail, firstName, otp) {
  return sendCodeMail(recipientEmail, firstName, otp, "admin_code");
}

// A login code: unpredictable (crypto), 6 digits.
const generateOTP = () => {
  return require("crypto").randomInt(100000, 1000000).toString();
};

const sendOTPSMS = async (phoneNumber, otp) => {
  console.log(
    `SMS OTP feature not implemented. Would send ${otp} to ${phoneNumber}`
  );
  return Promise.resolve(true);
};

// admin: true when an admin account is signing in (the admin portal sends
// admin: true to POST /login/request-otp): that code is never paused.
const sendOTP = async (recipient, otp, firstName, type = "email", { admin = false } = {}) => {
  if (process.env.NEXT_PUBLIC_ENV === "dev") {
    console.log("Sending OTP:", { type, recipient, firstName, otp });
  }
  try {
    // Validate OTP format
    if (!otp || otp.length !== 6) {
      throw new Error("Invalid OTP format");
    }

    // Send OTP based on delivery type
    if (type === "email") {
      return await sendOTPEmail(recipient, firstName, otp, { admin });
    } else if (type === "sms") {
      return await sendOTPSMS(recipient, otp);
    } else {
      throw new Error("Invalid OTP delivery type");
    }
  } catch (error) {
    console.error("Error in sendOTP:", {
      type,
      recipient,
      error: error.message,
    });
    throw error;
  }
};

const sendAdminLoginOtp = async (
  recipient,
  otp,
  firstName = "Admin",
  type = "email"
) => sendOTP(recipient, otp, firstName, type, { admin: true });

module.exports = {
  generateOTP,
  sendOTP,
  sendOTPEmail,
  sendOTPSMS,
  sendAdminLoginOtp,
  sendAdminOTPEmail,
};
