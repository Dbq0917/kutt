const { DEFAULT_EXPIRY_POLICY } = require("../utils/expiry-policy");

/**
 * Expiry policy support.
 *
 * Adds the two policy columns to `links` and creates `link_expiry_archives`.
 * The every-30-second cleanup archives expired links into that table before
 * deleting the live row, so the address is released for new links while the
 * old link's post-expiry fallback (404 / 410 / custom landing page) keeps
 * working through the archive read path.
 *
 * Existing links are backfilled with the classic "404" policy, preserving the
 * original behaviour.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
async function up(knex) {
  const hasExpiryPolicy = await knex.schema.hasColumn("links", "expiry_policy");
  if (!hasExpiryPolicy) {
    await knex.schema.alterTable("links", table => {
      table
        .string("expiry_policy", 16)
        .notNullable()
        .defaultTo(DEFAULT_EXPIRY_POLICY);
    });
  }

  const hasExpiryTarget = await knex.schema.hasColumn("links", "expiry_target");
  if (!hasExpiryTarget) {
    await knex.schema.alterTable("links", table => {
      table.string("expiry_target", 2040);
    });
  }

  // The column default already fills existing rows on most drivers; these
  // updates make the "legacy data -> 404" backfill explicit and cover any
  // driver/state where the column was added nullable or left empty.
  await knex("links")
    .update({ expiry_policy: DEFAULT_EXPIRY_POLICY })
    .whereNull("expiry_policy");
  await knex("links")
    .update({ expiry_policy: DEFAULT_EXPIRY_POLICY })
    .where("expiry_policy", "");

  const hasArchiveTable = await knex.schema.hasTable("link_expiry_archives");
  if (!hasArchiveTable) {
    await knex.schema.createTable("link_expiry_archives", table => {
      table.increments("id").primary();
      // Exact original address + domain scope. Matching is always equality,
      // never a prefix/like, so a reused address only hits the archive when
      // there is no live link for it.
      table.string("address").notNullable();
      table.integer("domain_id").unsigned();
      table.string("domain", 255);
      table.string("target", 2040).notNullable();
      table.dateTime("expire_in");
      table
        .string("expiry_policy", 16)
        .notNullable()
        .defaultTo(DEFAULT_EXPIRY_POLICY);
      table.string("expiry_target", 2040);
      table.integer("user_id").unsigned();
      table.string("link_uuid", 36);
      table
        .dateTime("archived_at")
        .notNullable()
        .defaultTo(knex.fn.now());

      table.index(
        ["address", "domain_id"],
        "link_expiry_archives_address_domain_index"
      );
    });
  }
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
async function down(knex) {
  await knex.schema.dropTableIfExists("link_expiry_archives");
  await knex.schema.alterTable("links", table => {
    table.dropColumn("expiry_target");
    table.dropColumn("expiry_policy");
  });
}

module.exports = {
  up,
  down,
};
