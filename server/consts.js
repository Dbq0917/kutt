const ROLES = {
  USER: "USER",
  ADMIN: "ADMIN"
};

// Placeholder domain_key for links on the default domain.
// The links table has no domains row for the default domain, so 0
// (an impossible domains.id) keeps the composite unique key concrete.
const DEFAULT_DOMAIN_KEY = 0;

module.exports = {
  DEFAULT_DOMAIN_KEY,
  ROLES,
}
