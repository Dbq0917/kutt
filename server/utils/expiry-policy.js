/**
 * Expiry policy for a short link.
 *
 * When a link reaches `expire_in` the original target is cut immediately.
 * The policy decides what the visitor gets instead:
 *   - "404"     -> the classic behaviour (redirect to /404 or the domain homepage)
 *   - "410"     -> HTTP 410 Gone
 *   - "landing" -> redirect to the owner's custom landing page (`expiry_target`)
 *
 * The same record shape is used for live `links` rows and for the archived
 * snapshots in `link_expiry_archives`, so the read path can resolve a policy
 * whether the live row still exists or the cleanup job has already freed the
 * address.
 */

const EXPIRY_POLICY = Object.freeze({
  NOT_FOUND: "404",
  GONE: "410",
  LANDING: "landing",
});

const DEFAULT_EXPIRY_POLICY = EXPIRY_POLICY.NOT_FOUND;

const POLICY_ALIASES = new Map([
  ["404", EXPIRY_POLICY.NOT_FOUND],
  ["not-found", EXPIRY_POLICY.NOT_FOUND],
  ["notfound", EXPIRY_POLICY.NOT_FOUND],
  ["missing", EXPIRY_POLICY.NOT_FOUND],
  ["default", EXPIRY_POLICY.NOT_FOUND],
  ["gone", EXPIRY_POLICY.GONE],
  ["410", EXPIRY_POLICY.GONE],
  ["permanent-gone", EXPIRY_POLICY.GONE],
  ["landing", EXPIRY_POLICY.LANDING],
  ["page", EXPIRY_POLICY.LANDING],
  ["custom", EXPIRY_POLICY.LANDING],
  ["redirect", EXPIRY_POLICY.LANDING],
  ["fallback", EXPIRY_POLICY.LANDING],
  ["destination", EXPIRY_POLICY.LANDING],
]);

function addProtocol(value) {
  return /^(\w+:|\/\/)/.test(value) ? value : `http://${value}`;
}

// Canonicalize a policy value coming from an API body, a form or a stored
// row. Unknown values are returned lower-cased so the validator can reject
// them instead of silently changing behaviour.
function normalizeExpiryPolicy(value) {
  if (value === null || value === undefined || value === "") {
    return DEFAULT_EXPIRY_POLICY;
  }

  const key = String(value).trim().toLowerCase();
  return POLICY_ALIASES.get(key) || key;
}

function isValidExpiryPolicy(value) {
  return Object.values(EXPIRY_POLICY).includes(value);
}

function normalizeExpiryTarget(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return addProtocol(trimmed);
}

// SQLite returns datetimes as "YYYY-MM-DD HH:mm:ss" UTC strings while
// mysql/pg may return Date instances; mirror utils.parseDatetime here so this
// module stays dependency-free and safe to unit test.
function parseExpiryDate(value) {
  if (value instanceof Date) return value;
  const text = String(value);
  return new Date(text.endsWith("Z") ? text : `${text.replace(" ", "T")}Z`);
}

function isLinkExpired(link, now = new Date()) {
  if (!link || !link.expire_in) return false;
  return parseExpiryDate(link.expire_in).getTime() <= now.getTime();
}

/**
 * Resolve the response for an expired/archived record.
 *
 * @returns {{ action: "not-found" | "gone" | "redirect", status?: number, location?: string }}
 */
function resolveExpiryOutcome(record = {}) {
  const policy = normalizeExpiryPolicy(
    record.expiry_policy ?? record.expiryPolicy
  );

  if (policy === EXPIRY_POLICY.GONE) {
    return { action: "gone", status: 410 };
  }

  if (policy === EXPIRY_POLICY.LANDING) {
    const location = normalizeExpiryTarget(
      record.expiry_target ?? record.expiryTarget
    );
    // A landing policy without a usable target must never redirect somewhere
    // empty; fall back to the legacy 404 flow.
    if (location) {
      return { action: "redirect", status: 302, location };
    }
  }

  return { action: "not-found", status: 404 };
}

module.exports = {
  EXPIRY_POLICY,
  DEFAULT_EXPIRY_POLICY,
  normalizeExpiryPolicy,
  isValidExpiryPolicy,
  normalizeExpiryTarget,
  parseExpiryDate,
  isLinkExpired,
  resolveExpiryOutcome,
};
