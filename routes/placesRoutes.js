// routes/placesRoutes.js — place gazetteer reads for location search.
const express = require("express");
const router = express.Router();
const placesController = require("../controllers/placesController");
const { memoryCache } = require("../utils/httpCache");

router.get("/index", memoryCache, placesController.getPlacesIndex);
router.get("/stays", memoryCache, placesController.suggestStays);

module.exports = router;
