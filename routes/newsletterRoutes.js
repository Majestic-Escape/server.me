const express = require('express');
const { subscribeToNewsletter, bulkSubscribeToNewsletter } = require('../controllers/newsletterController');
const authMiddleware = require('../middleware/authMiddleware');
const { requireAdmin } = require('../middleware/authz');

const router = express.Router();

router.post('/', subscribeToNewsletter);
// Was public: anyone could insert any number of addresses (no client calls it).
router.post('/bulk', authMiddleware, requireAdmin, bulkSubscribeToNewsletter);

module.exports = router;
