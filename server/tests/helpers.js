const path = require("node:path");

process.env.JWT_SECRET = "securekey";
process.env.DB_CLIENT = "better-sqlite3";
process.env.DB_FILENAME = ":memory:";
process.env.REDIS_ENABLED = "false";
process.env.DEFAULT_DOMAIN = "localhost:3000";

const knexLib = require("knex");

const knexModulePath = require.resolve("../knex");

// Creates a fresh in-memory SQLite connection and points every server module
// that requires "../knex" at it via the require cache, so the whole query /
// handler stack runs against the test database instead of opening a file pool.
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

async function createDomain(knex, id, address, overrides = {}) {
  await knex("domains").insert({
    id,
    address,
    uuid: knex.fn.uuid(),
    ...overrides,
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

// Minimal Express-like request/response doubles for calling handlers directly.
function createMockReq({
  address = "example",
  host = "localhost:3000",
  isHTML = false,
  userAgent = "node-test-runner",
  headers = {},
  params,
  body = {},
  user = null,
} = {}) {
  const headerMap = {
    host,
    "user-agent": userAgent,
    ...headers,
  };

  return {
    params: params || { id: address },
    path: `/${address}`,
    headers: headerMap,
    ip: "127.0.0.1",
    isHTML,
    body,
    user,
    get(name) {
      return headerMap[String(name).toLowerCase()];
    },
  };
}

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    redirectedTo: null,
    rendered: null,
    jsonBody: null,
    sentBody: null,
    locals: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
    redirect(url) {
      this.statusCode = 302;
      this.headers.Location = url;
      this.redirectedTo = url;
      return this;
    },
    render(view, data) {
      this.rendered = { view, data };
      return this;
    },
    json(body) {
      this.jsonBody = body;
      return this;
    },
    send(body) {
      this.sentBody = body;
      return this;
    },
  };

  return res;
}

module.exports = {
  createKnex,
  migrate,
  createDomain,
  createUser,
  createMockReq,
  createMockRes,
};
