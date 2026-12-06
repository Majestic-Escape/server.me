// models/CalendarSyncAck.js
//
// "This stay is listed only on Majestic Escape", said by its host so the
// calendar-sync reminder stops (docs/host-calendar-reminder.md).
//
// `_id` IS the listing id: one row per stay by construction, so there is no
// index to create (autoIndex is off in production) and two quick clicks cannot
// make two rows. The row only counts while the stay has no connection; once a
// site is connected the reminder deletes it (reminder.js).
const mongoose = require("mongoose");

const calendarSyncAckSchema = new mongoose.Schema(
  {
    _id: { type: mongoose.Schema.Types.ObjectId, required: true }, // the listing
    hostId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

module.exports = mongoose.model("CalendarSyncAck", calendarSyncAckSchema);
