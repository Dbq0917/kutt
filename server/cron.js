const query = require("./queries");

// Every 30 seconds: archive expired links (preserving their post-expiry
// policy fallback) and then delete the live rows so the addresses are freed
// for new links. The read path falls back to the archive when no live link
// matches the requested address.
function runExpiryCleanup() {
  return query.linkArchive
    .archiveExpiredLinks(new Date())
    .catch((error) => {
      console.error("Expiry cleanup failed:", error);
    });
}

setInterval(runExpiryCleanup, 30_000);

module.exports = {
  runExpiryCleanup
};
