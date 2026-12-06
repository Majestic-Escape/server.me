// utils/sendWelcomeMail.js: the welcome mail (and, while the host commission
// offer runs, the offer mail). Both are sent by utils/sendEmail.js deliver()
// (platform email switch, timeout, email log).
require("dotenv").config();
const { deliver, DEFAULT_SENDER } = require("./sendEmail");

const templateMail = (recipientEmail, firstName, templateId) =>
  deliver({
    to: recipientEmail,
    kind: "template",
    templateId,
    payload: {
      sender: DEFAULT_SENDER,
      to: [{ email: recipientEmail }],
      templateId,
      params: {
        firstName: firstName,
      },
    },
    errorPrefix: "Failed to send OTP email",
  });

async function sendWelcomeMail(recipientEmail, firstName) {
  const offer = process.env.HOST_COMMISSION_OFFER.trim() === "true";
  const response = await templateMail(recipientEmail, firstName, parseInt(process.env.WELCOME_MAIL_TEMPLATE_ID));
  if (offer) {
    await templateMail(recipientEmail, firstName, parseInt(process.env.OFFER_MAIL_TEMPLATE_ID));
  }
  return response;
}

module.exports = {
  sendWelcomeMail,
};
