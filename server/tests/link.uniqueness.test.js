const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createKnex,
  migrate,
  createDomain,
  createUser,
} = require("./helpers");

test.beforeEach(async (context) => {
  const knex = createKnex();
  await migrate(knex);
  await createUser(knex, 1);
  context.knex = knex;
});

test.afterEach(async (context) => {
  await context.knex.destroy();
});

test("concurrent link creation with the same custom address keeps only one row", async (context) => {
  const { knex } = context;

  const linkQueries = require("../queries/link.queries");

  const payload = {
    address: "promo",
    target: "https://example.com/landing",
    domain_key: "0",
    user_id: 1,
  };

  const [first, second] = await Promise.all([
    linkQueries.create({ ...payload }),
    linkQueries.create({ ...payload }),
  ]);

  const rows = await knex("links").where({ address: "promo", domain_key: "0" });
  assert.equal(rows.length, 1, "the unique constraint must collapse concurrent inserts to one row");

  assert.equal(first.id, rows[0].id);
  assert.equal(second.id, first.id, "the losing request receives the existing link");
  assert.equal(second.isConflict, true, "the losing request is flagged as a unique-conflict fallback");
  assert.equal(first.isConflict, undefined);

  // The same address on a different domain key is a different link and must be allowed.
  await createDomain(knex, 7, "brand.example");
  const otherDomain = await linkQueries.create({
    address: "promo",
    target: "https://example.com/brand",
    domain_id: 7,
    domain_key: "brand.example",
    user_id: 1,
  });
  assert.notEqual(otherDomain.id, first.id);

  const allRows = await knex("links").where({ address: "promo" });
  assert.equal(allRows.length, 2, "same address on a different normalized domain stays independent");
});

test("migration merges duplicate links into the earliest row without losing visit details", async (context) => {
  const { knex } = context;

  await createDomain(knex, 1, "shop.example");
  await createDomain(knex, 2, "blog.example");

  // Recreate the legacy schema state: no domain_key column, no unique constraint,
  // so the check-then-insert race could leave duplicate rows behind.
  await knex.schema.alterTable("links", (table) => {
    table.dropColumn("domain_key");
  });
  await knex.raw("DROP INDEX IF EXISTS links_domain_key_address_unique");

  await knex("links").insert([
    { id: 10, address: "sale", target: "https://shop.example/old", domain_id: null, visit_count: 3, uuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
    { id: 11, address: "sale", target: "https://shop.example/new", domain_id: null, visit_count: 2, uuid: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" },
    // Same address on another domain: must never be folded into the default-domain group.
    { id: 12, address: "sale", target: "https://blog.example/post", domain_id: 2, visit_count: 9, uuid: "cccccccc-cccc-cccc-cccc-cccccccccccc" },
  ]);

  await knex("visits").insert([
    { link_id: 10, total: 3, countries: JSON.stringify({ US: 3 }), referrers: JSON.stringify({ Direct: 3 }), created_at: knex.fn.now() },
    { link_id: 11, total: 2, countries: JSON.stringify({ JP: 2 }), referrers: JSON.stringify({ Direct: 2 }), created_at: knex.fn.now() },
    { link_id: 12, total: 9, countries: JSON.stringify({ FR: 9 }), referrers: JSON.stringify({ Direct: 9 }), created_at: knex.fn.now() },
  ]);

  const migration = require("../migrations/20261203090000_link_domain_key_unique");
  await migration.up(knex);

  const defaultDomainRows = await knex("links").where({ address: "sale", domain_key: "0" });
  assert.equal(defaultDomainRows.length, 1, "duplicates on the default domain are merged");
  assert.equal(defaultDomainRows[0].id, 10, "the earliest link is the survivor");
  assert.equal(defaultDomainRows[0].visit_count, 5, "visit counts are summed onto the survivor");

  const otherDomainRows = await knex("links").where({ address: "sale", domain_key: "blog.example" });
  assert.equal(otherDomainRows.length, 1, "the other domain's same-address link is untouched");

  const survivorVisits = await knex("visits").where({ link_id: 10 }).orderBy("id");
  assert.equal(survivorVisits.length, 2, "every visit detail row is re-attached to the survivor");
  assert.deepEqual(
    survivorVisits.map((visit) => visit.total).sort(),
    [2, 3],
    "visit detail rows from both duplicate links are preserved"
  );

  const orphanVisits = await knex("visits").whereIn("link_id", [11]);
  assert.equal(orphanVisits.length, 0, "no visit remains pointing at the deleted duplicate");

  const index = await knex
    .from("sqlite_master")
    .where({ name: "links_domain_key_address_unique" })
    .first();
  assert.ok(index, "the composite unique index exists after migration");
});
