const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.DB_CLIENT = "better-sqlite3";
process.env.DB_FILENAME = ":memory:";
process.env.DB_POOL_MIN = "1";
process.env.DB_POOL_MAX = "1";
process.env.JWT_SECRET = "testsecret";

const knex = require("../knex");
const { createDomainTable } = require("../models/domain.model");
const { createUserTable } = require("../models/user.model");
const { createLinkTable } = require("../models/link.model");
const { createVisitTable } = require("../models/visit.model");
const visitProcessor = require("./visit");

const link = { id: 1, user_id: 1 };

const visitData = {
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  ip: "1.2.3.4",
  country: "US",
  referrer: "https://example.com/page",
  link
};

async function getVisitCount() {
  const row = await knex("links").select("visit_count").where({ id: link.id }).first();
  return row.visit_count;
}

before(async () => {
  await createDomainTable(knex);
  await createUserTable(knex);
  await createLinkTable(knex);
  await createVisitTable(knex);
  await knex("users").insert({
    id: link.user_id,
    email: "user@example.com",
    password: "hashedpassword",
    verified: true
  });
  await knex("links").insert({
    id: link.id,
    address: "abc123",
    target: "https://example.com",
    user_id: link.user_id
  });
});

after(async () => {
  await knex.destroy();
});

test("records the counter and the visit details together", async () => {
  await visitProcessor({ data: visitData });

  assert.equal(await getVisitCount(), 1);
  const visit = await knex("visits").where({ link_id: link.id }).first();
  assert.ok(visit, "expected a visit row for the current hour bucket");
  assert.equal(visit.total, 1);
});

test("rolls back the counter when the visit details write fails", async () => {
  await knex.schema.dropTable("visits");

  await assert.rejects(visitProcessor({ data: visitData }));

  assert.equal(
    await getVisitCount(),
    1,
    "visit_count must not be incremented when the details write fails"
  );
});
