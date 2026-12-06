// utils/otpUtils.js: registration codes. The mail itself is sent by
// utils/sendEmail.js deliver() (platform email switch, timeout, email log).
require("dotenv").config();
const { deliver, DEFAULT_SENDER } = require("./sendEmail");

/**
 * Sends OTP email using Brevo's API
 * @param {string} recipientEmail - Recipient's email address
 * @param {string} firstName - Recipient's first name
 * @param {string} otp - Generated OTP code
 * @returns {Promise} API response
 */
async function sendOTPEmail(recipientEmail, firstName, otp) {
  const templateId = parseInt(process.env.REGISTRATION_OTP_TEMPLATE_ID);
  return deliver({
    to: recipientEmail,
    kind: "code",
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

/**
 * Generates a random 6-digit OTP. Unpredictable (crypto): Math.random is guessable from a few outputs.
 * @returns {string} 6-digit OTP
 */
const generateOTP = () => {
  return require("crypto").randomInt(100000, 1000000).toString();
};

/**
 * Sends OTP via SMS (placeholder for SMS implementation)
 * @param {string} phoneNumber - Recipient's phone number
 * @param {string} otp - Generated OTP
 * @returns {Promise} Promise resolving to SMS send result
 */
const sendOTPSMS = async (phoneNumber, otp) => {
  console.log(
    `SMS OTP feature not implemented. Would send ${otp} to ${phoneNumber}`
  );
  return Promise.resolve(true);
};

/**
 * Main function to send OTP via either email or SMS
 * @param {string} recipient - Email or phone number
 * @param {string} otp - Generated OTP
 * @param {string} firstName - Recipient's first name
 * @param {string} type - Type of OTP delivery ('email' or 'sms')
 * @returns {Promise} Promise resolving to send result
 */
const sendOTP = async (recipient, otp, name, type = "email") => {
  if (process.env.NEXT_PUBLIC_ENV === "dev") {
    console.log("Sending OTP:", { type, recipient, name, otp });
  }
  try {
    // Validate OTP format
    if (!otp || otp.length !== 6) {
      throw new Error("Invalid OTP format");
    }

    // Send OTP based on delivery type
    if (type === "email") {
      return await sendOTPEmail(recipient, name, otp);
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

module.exports = {
  generateOTP,
  sendOTP,
  sendOTPEmail,
  sendOTPSMS,
};
