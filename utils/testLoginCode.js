// Fixed sign-in code for the fake test accounts of the dev and staging environments, which send no email.
// Active only when TEST_LOGIN_CODE is 6 digits and TEST_LOGIN_DOMAIN is a reserved `.test` domain (no real
// mailbox can have one). Live never sets either, so every live code stays random.
function testLoginCodeFor(email) {
  const code = process.env.TEST_LOGIN_CODE || "";
  const domain = (process.env.TEST_LOGIN_DOMAIN || "").trim().toLowerCase();
  if (!/^\d{6}$/.test(code) || !domain.endsWith(".test") || typeof email !== "string") return null;
  return email.trim().toLowerCase().endsWith(`@${domain}`) ? code : null;
}

module.exports = { testLoginCodeFor };
