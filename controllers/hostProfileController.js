// controllers/hostProfileController.js
const User = require('../models/User');
const { nameProblem, CONTACT_INFO_NOT_ALLOWED } = require('../utils/publicTextPolicy');
const { generateOtp, sendGuestLoginOtpEmail } = require('../utils/sendOtpUtils');
const { signInRefusal, SIGN_IN_PAUSED } = require('../utils/sendEmail');

// POST /host/host-profile/send-otp (signed-in user, used by the mobile app's "Become a host" flow).
// It used to import the OTP helper as if the module itself were the function (a TypeError, so every call
// answered 500) and never mailed the code. Now: a crypto code, mailed to the account's own address through
// the one mail sender (platform email switch, timeout, email log); while sign-in codes are paused it answers
// 503 EMAIL_PAUSED before saving anything, like the sign-in endpoints.
exports.sendOtp = async (req, res) => {
  try {
    const userId = req.user.id; // Assuming user ID is available in req.user
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (user.isLocked()) {
      return res.status(403).json({ message: 'Too many OTP attempts. Please try again later.' });
    }

    const paused = await signInRefusal(user.email);
    if (paused) return res.status(503).json(paused);

    const otp = generateOtp();
    user.otp = {
      value: otp,
      expiry: Date.now() + 10 * 60 * 1000 // OTP valid for 10 minutes
    };
    user.otpRetries = 0;

    await user.save();

    await sendGuestLoginOtpEmail(user.email, user.firstName || 'there', otp);
    return res.status(200).json({ message: 'OTP sent successfully.' });
  } catch (error) {
    if (error && error.code === 'EMAIL_PAUSED') return res.status(503).json({ ...SIGN_IN_PAUSED });
    console.error(error);
    res.status(500).json({ message: 'Internal server error.' });
  }
};

exports.verifyOtp = async (req, res) => {
  try {
    const { otp, firstName, lastName, bio } = req.body;
    const userId = req.user.id; // Assuming user ID is available in req.user

    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (user.isLocked()) {
      return res.status(403).json({ message: 'Too many OTP attempts. Please try again later.' });
    }

    if (!user.otp || user.otp.value !== otp || user.otp.expiry < Date.now()) {
      user.otpRetries += 1;

      if (user.otpRetries >= 5) {
        user.lockUntil = Date.now() + 30 * 60 * 1000; // Lock for 30 minutes
      }

      await user.save();
      return res.status(400).json({ message: 'Invalid or expired OTP.' });
    }

    // Reset OTP-related fields
    user.otp = null;
    user.otpRetries = 0;
    user.lockUntil = null;

    // Contact lock-down: names are shown to the other party
    const nameError = nameProblem(firstName, "First name") || nameProblem(lastName, "Last name");
    if (nameError) {
      return res.status(422).json({ success: false, code: CONTACT_INFO_NOT_ALLOWED, message: nameError, statusCode: 422, fields: [nameProblem(firstName, "First name") ? "firstName" : "lastName"] });
    }

    // Update user role and additional fields
    user.role = 'host'; // Update role to host
    user.firstName = firstName || user.firstName;
    user.lastName = lastName || user.lastName;
    user.bio = bio || user.bio;

    await user.save();

    return res.status(200).json({ message: 'Host profile created successfully.', user });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Internal server error.' });
  }
};
