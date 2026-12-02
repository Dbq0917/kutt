const { DEFAULT_DOMAIN_KEY } = require("../consts");

/**
 * Adds a normalized domain_key column to links and enforces a composite
 * unique constraint on (domain_key, address). Pre-existing duplicate links
 * are merged into the earliest row of each group: visit rows are re-attached
 * to the survivor, visit counts are summed, and the duplicates are deleted.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
async function up(knex) {
  const hasDomainKey = await knex.schema.hasColumn("links", "domain_key");
  if (!hasDomainKey) {
    await knex.schema.alterTable("links", table => {
      table
        .string("domain_key")
        .notNullable()
        .defaultTo(String(DEFAULT_DOMAIN_KEY));
    });
  }

  const hasUniqueIndex = await hasLinksDomainKeyUnique(knex);
  if (hasDomainKey && hasUniqueIndex) {
    // Fresh installs already create the column and unique index in the model.
    return;
  }

  // Backfill domain_key from the joined domains table. Links without a
  // custom domain keep the 0 placeholder; different domains never share a key.
  await knex("links")
    .update({
      domain_key: knex.raw(
        "COALESCE((SELECT LOWER(domains.address) FROM domains WHERE domains.id = links.domain_id), ?)",
        [String(DEFAULT_DOMAIN_KEY)]
      )
    })

  // Find duplicate groups sharing the same normalized domain key + address.
  const duplicateGroups = await knex("links")
    .select("domain_key", "address")
    .count("* as count")
    .groupBy("domain_key", "address")
    .having(knex.raw("COUNT(*)"), ">", 1);

  for (const group of duplicateGroups) {
    const links = await knex("links")
      .where({ domain_key: group.domain_key, address: group.address })
      .orderBy("id", "asc");

    const [survivor, ...duplicates] = links;
    const duplicateIds = duplicates.map(link => link.id);

    await knex.transaction(async trx => {
      // Move every visit detail row to the earliest link so no stats are lost.
      await trx("visits")
        .whereIn("link_id", duplicateIds)
        .update({ link_id: survivor.id });

      const [{ total: mergedVisitCount }] = await trx("visits")
        .where("link_id", survivor.id)
        .sum("total as total");

      await trx("links")
        .where("id", survivor.id)
        .update({
          visit_count: mergedVisitCount || 0,
          updated_at: knex.fn.now()
        });

      await trx("links").whereIn("id", duplicateIds).del();
    });
  }

  if (!hasUniqueIndex) {
    await knex.schema.alterTable("links", table => {
      table.unique(["domain_key", "address"], {
        indexName: "links_domain_key_address_unique"
      });
    });
  }
}

async function hasLinksDomainKeyUnique(knex) {
  const driverName = knex.client.driverName;
  const isSQLite = driverName === "sqlite3" || driverName === "better-sqlite3";
  const isMySQL = driverName === "mysql" || driverName === "mysql2";

  if (isSQLite) {
    const row = await knex
      .from("sqlite_master")
      .where({ type: "index", name: "links_domain_key_address_unique" })
      .first();
    return !!row;
  }

  if (isMySQL) {
    const rows = await knex.raw(
      "SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'links' AND index_name = ?",
      ["links_domain_key_address_unique"]
    );
    return rows.length > 0;
  }

  const rows = await knex.raw(
    "SELECT 1 FROM pg_indexes WHERE tablename = 'links' AND indexname = ?",
    ["links_domain_key_address_unique"]
  );
  return rows.rows.length > 0;
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
async function down(knex) {
  const driverName = knex.client.driverName;
  if (driverName === "mysql" || driverName === "mysql2") {
    await knex.raw("DROP INDEX links_domain_key_address_unique ON links");
  } else {
    await knex.raw("DROP INDEX IF EXISTS links_domain_key_address_unique");
  }

  await knex.schema.alterTable("links", table => {
    table.dropColumn("domain_key");
  });
}

module.exports = {
  up,
  down,
};
