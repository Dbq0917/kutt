const path = require("node:path");

process.env.JWT_SECRET = "securekey";
process.env.DB_CLIENT = "better-sqlite3";
process.env.DB_FILENAME = ":memory:";
process.env.REDIS_ENABLED = "false";

const knexLib = require("knex");

const knexModulePath = require.resolve("../knex");

function createKnex() {
  const db = knexLib({
    client: "better-sqlite3",
    connection: { filename: ":memory:" },
    useNullAsDefault: true,
  });

  db.isSQLite = true;
  db.isMySQL = false;
  db.isPostgres = false;
  db.compatibleILIKE = "andWhereLike";

  // Point every server module that requires "../knex" at this exact path at
  // the per-test in-memory connection, so no real database pool is opened.
  require.cache[knexModulePath] = {
    id: knexModulePath,
    filename: knexModulePath,
    loaded: true,
    exports: db,
  };

  return db;
}

async function migrate(knex) {
  const migrationsDirectory = path.join(__dirname, "..", "migrations");
  await knex.migrate.latest({
    directory: migrationsDirectory,
    tableName: "knex_migrations",
    disableMigrationsListValidation: true,
  });
}

async function createDomain(knex, id, address) {
  await knex("domains").insert({
    id,
    address,
    uuid: knex.fn.uuid(),
  });
}

async function createUser(knex, id) {
  await knex("users").insert({
    id,
    email: `user${id}@example.com`,
    password: "hashed-password",
    apikey: `apikey-${id}`,
    verified: true,
    banned: false,
    role: "USER",
  });
}

module.exports = {
  createKnex,
  migrate,
  createDomain,
  createUser,
};
