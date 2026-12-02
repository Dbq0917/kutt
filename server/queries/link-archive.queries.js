const knex = require("../knex");
const redis = require("../redis");
const env = require("../env");
const utils = require("../utils");
const { DEFAULT_EXPIRY_POLICY } = require("../utils/expiry-policy");

const TABLE = "link_expiry_archives";

function normalizeMatch(match) {
  const normalized = { ...match };

  if (normalized.address) {
    normalized["address"] = normalized.address;
  }

  return normalized;
}

// Latest archived snapshot for an exact address + domain scope. When an address
// was archived more than once (old link expired, address reused, new link
// expired later) the most recent archive represents the current occupant.
async function find(match) {
  return knex(TABLE)
    .select("*")
    .where(normalizeMatch(match))
    .orderBy("archived_at", "desc")
    .orderBy("id", "desc")
    .first();
}

async function insertSnapshot(trx, link) {
  await trx(TABLE).insert({
    address: link.address,
    domain_id: link.domain_id == null ? null : link.domain_id,
    domain: link.domain || null,
    target: link.target,
    expire_in: link.expire_in || null,
    expiry_policy: link.expiry_policy || DEFAULT_EXPIRY_POLICY,
    expiry_target: link.expiry_target || null,
    user_id: link.user_id || null,
    link_uuid: link.uuid || null,
    archived_at: knex.fn.now(),
  });
}

/**
 * Archive every live link whose expire_in has passed, then delete the live
 * row. Archiving and deletion happen in one transaction per link so the
 * fallback record is never lost if the delete fails. Deleting the live row is
 * what releases the (address, domain) for a brand-new link; the archive keeps
 * serving the old link's policy on the read path when no live link matches.
 */
async function archiveExpiredLinks(now = new Date()) {
  const cutoff = utils.dateToUTC(now);
  const expiredLinks = await knex("links")
    .select("*")
    .where("expire_in", "<", cutoff);

  const archived = [];

  for (const link of expiredLinks) {
    await knex.transaction(async trx => {
      await insertSnapshot(trx, link);
      await trx("links").where("id", link.id).delete();
    });

    if (env.REDIS_ENABLED) {
      redis.remove.link(link);
    }

    archived.push({
      id: link.id,
      address: link.address,
      domain_id: link.domain_id == null ? null : link.domain_id,
      expiry_policy: link.expiry_policy || DEFAULT_EXPIRY_POLICY,
    });
  }

  return { archived: archived.length, links: archived };
}

module.exports = {
  TABLE,
  find,
  insertSnapshot,
  archiveExpiredLinks,
};
