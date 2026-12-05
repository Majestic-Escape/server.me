// Preloaded (node -r) into the scripts the suites run as child processes
// against the shared test database. The app connects with autoIndex: false
// (index.js) and setup.js creates the indexes production has, explicitly; a
// child that let Mongoose build every schema index (admins.email_1, unique)
// would change the database under later tests (site-hero-audit SEC-H).
require("mongoose").set("autoIndex", false);
