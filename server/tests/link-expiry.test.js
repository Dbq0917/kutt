const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  createKnex,
  migrate,
  createDomain,
  createMockReq,
  createMockRes,
} = require("./helpers");

// Install the per-file in-memory knex into the server module cache BEFORE any
// server module that requires "../knex" is loaded.
const knex = createKnex();

const utils = require("../utils");
const expiryPolicy = require("../utils/expiry-policy");
const linkQueries = require("../queries/link.queries");
const linkArchiveQueries = require("../queries/link-archive.queries");
const linksHandler = require("../handlers/links.handler");
const validators = require("../handlers/validators.handler");
const helpersHandler = require("../handlers/helpers.handler");
const policyMigration = require("../migrations/20261203103000_link_expiry_policy");

const knexLib = require("knex");
const express = require("express");
const asyncHandler = require("../utils/asyncHandler");
const fs = require("node:fs");
const path = require("node:path");

const past = (ms = 60_000) => utils.dateToUTC(new Date(Date.now() - ms));
const future = (ms = 60_000) => utils.dateToUTC(new Date(Date.now() + ms));

before(async () => {
  await migrate(knex);
  await knex("users").insert({
    id: 1,
    email: "user1@example.com",
    password: "hashed-password",
    apikey: "apikey-1",
    verified: true,
    banned: false,
    role: "USER",
  });
});

beforeEach(async () => {
  await knex("visits").del().catch(() => {});
  await knex("link_expiry_archives").del();
  await knex("links").del();
  await knex("domains").del();
});

after(async () => {
  await knex.destroy();
});

async function invokeRedirect(address, overrides = {}) {
  const req = createMockReq({ address, ...overrides });
  const res = createMockRes();
  let nextCalled = false;
  await linksHandler.redirect(req, res, () => {
    nextCalled = true;
  });
  return { req, res, nextCalled };
}

describe("link-expiry", () => {
  test("migrations ship the policy columns, the archive table and a 404 default", async () => {
    assert.ok(await knex.schema.hasColumn("links", "expiry_policy"));
    assert.ok(await knex.schema.hasColumn("links", "expiry_target"));
    assert.ok(await knex.schema.hasTable("link_expiry_archives"));

    // Writes that omit the two new columns must still succeed ("多两列不能让写入失败").
    await knex("links").insert({
      address: "raw-insert",
      target: "https://raw.example",
      uuid: crypto.randomUUID(),
    });
    const row = await knex("links").where({ address: "raw-insert" }).first();
    assert.equal(row.expiry_policy, "404");
    assert.equal(row.expiry_target, null);
  });

  test("a legacy links table is backfilled to the 404 policy by the migration", async () => {
    const legacyDb = knexLib({
      client: "better-sqlite3",
      connection: { filename: ":memory:" },
      useNullAsDefault: true,
    });
    legacyDb.isSQLite = true;

    await legacyDb.schema.createTable("links", table => {
      table.increments("id").primary();
      table.string("address").notNullable();
      table.string("target", 2040).notNullable();
      table.dateTime("expire_in");
      table.dateTime("created_at");
      table.dateTime("updated_at");
    });
    await legacyDb("links").insert({
      id: 1,
      address: "legacy-link",
      target: "https://legacy.example",
      expire_in: "2020-01-01 00:00:00",
    });

    await policyMigration.up(legacyDb);
    const legacyRow = await legacyDb("links").where({ id: 1 }).first();
    assert.equal(legacyRow.expiry_policy, "404", "old data is completed with the 404 policy");
    assert.equal(legacyRow.expiry_target, null);
    assert.ok(await legacyDb.schema.hasTable("link_expiry_archives"));

    // The migration is idempotent.
    await policyMigration.up(legacyDb);

    await legacyDb.destroy();
  });

  test("creating a link without a policy keeps the classic 404 behaviour", async () => {
    const link = await linkQueries.create({
      address: "plain-expiry",
      target: "https://plain.example",
      expire_in: past(),
      user_id: 1,
    });
    assert.equal(link.expiry_policy, "404");
    assert.equal(link.expiry_target, null);
  });

  test("expiry detection only triggers at or after expire_in", () => {
    assert.equal(expiryPolicy.isLinkExpired({ expire_in: past(1000) }), true);
    assert.equal(expiryPolicy.isLinkExpired({ expire_in: future(60_000) }), false);
    assert.equal(expiryPolicy.isLinkExpired({ expire_in: null }), false);
    assert.equal(expiryPolicy.isLinkExpired({}), false);
  });

  test("the half-minute cleanup removes expired live links and leaves future ones", async () => {
    await linkQueries.create({ address: "cleanup-old", target: "https://old.example", expire_in: past(120_000) });
    await linkQueries.create({ address: "cleanup-new", target: "https://new.example", expire_in: future(120_000) });

    const result = await linkArchiveQueries.archiveExpiredLinks(new Date());

    assert.equal(result.archived, 1);
    assert.equal((await knex("links").where({ address: "cleanup-old" })).length, 0);
    const kept = await knex("links").where({ address: "cleanup-new" }).first();
    assert.ok(kept, "a link whose expiry is still in the future must not be touched");
  });

  test("an unknown address with no archive follows the legacy 404 redirect", async () => {
    const { res } = await invokeRedirect("nobody-home");
    assert.equal(res.statusCode, 302);
    assert.equal(res.redirectedTo, "/404");
  });

  test("an expired default-policy link cuts the target and uses the legacy 404 flow immediately", async () => {
    await linkQueries.create({
      address: "expired-default",
      target: "https://secret-target.example",
      expire_in: past(),
    });

    const { res } = await invokeRedirect("expired-default");
    assert.equal(res.redirectedTo, "/404");
    assert.notEqual(res.redirectedTo, "https://secret-target.example");
  });

  test("preserved paths are passed through to the next route handler", async () => {
    const { nextCalled } = await invokeRedirect("login");
    assert.equal(nextCalled, true);
  });

  test("cron keeps the 30 second interval and runs the archive cleanup", () => {
    const cronSource = fs.readFileSync(path.join(__dirname, "..", "cron.js"), "utf8");
    assert.match(cronSource, /setInterval\(runExpiryCleanup,\s*30_000\)/);
    assert.match(cronSource, /linkArchive\s*\.\s*archiveExpiredLinks/);
  });
});

describe("link-expiry-policy", () => {
  let server;
  let baseUrl;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.isHTML = /html/i.test(req.headers.accept || "");
      next();
    });

    app.post(
      "/__policy_check",
      ...validators.expiryPolicyValidators,
      helpersHandler.verify,
      (req, res) => {
        res.status(200).json({
          ok: true,
          policy: req.body.expiry_policy,
          target: req.body.expiry_target || null,
        });
      }
    );

    app.get("/:id", asyncHandler(linksHandler.redirect));

    app.use((error, req, res, _next) => {
      res.status(error.statusCode || 500).json({ error: error.message });
    });

    await new Promise(resolve => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    // fetch/undici keeps idle keep-alive sockets open; close them so
    // server.close() does not wait on the test process's connections.
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });

  async function httpGet(address, options = {}) {
    return fetch(`${baseUrl}/${address}`, { redirect: "manual", ...options });
  }

  test("policy normalization and outcome resolution cover 404, 410 and landing", () => {
    assert.equal(expiryPolicy.normalizeExpiryPolicy("410"), "410");
    assert.equal(expiryPolicy.normalizeExpiryPolicy("Gone"), "410");
    assert.equal(expiryPolicy.normalizeExpiryPolicy("page"), "landing");
    assert.equal(expiryPolicy.normalizeExpiryPolicy(undefined), "404");
    assert.equal(expiryPolicy.isValidExpiryPolicy("landing"), true);
    assert.equal(expiryPolicy.isValidExpiryPolicy("bogus"), false);

    assert.deepEqual(expiryPolicy.resolveExpiryOutcome({ expiry_policy: "404" }), {
      action: "not-found",
      status: 404,
    });
    assert.deepEqual(expiryPolicy.resolveExpiryOutcome({ expiry_policy: "410" }), {
      action: "gone",
      status: 410,
    });

    const landing = expiryPolicy.resolveExpiryOutcome({
      expiry_policy: "landing",
      expiry_target: "landing-page.example/welcome",
    });
    assert.equal(landing.action, "redirect");
    assert.equal(landing.status, 302);
    assert.equal(landing.location, "http://landing-page.example/welcome");

    // A landing policy without a target must not redirect to an empty location.
    assert.equal(
      expiryPolicy.resolveExpiryOutcome({ expiry_policy: "landing", expiry_target: "" }).action,
      "not-found"
    );
  });

  test("create persists the 410 and landing policies and their landing target", async () => {
    const gone = await linkQueries.create({
      address: "policy-gone",
      target: "https://gone.example",
      expire_in: past(),
      expiry_policy: "410",
    });
    assert.equal(gone.expiry_policy, "410");
    assert.equal(gone.expiry_target, null);

    const landing = await linkQueries.create({
      address: "policy-landing",
      target: "https://original.example",
      expire_in: past(),
      expiry_policy: "landing",
      expiry_target: "https://customers.example/landing",
    });
    assert.equal(landing.expiry_policy, "landing");
    assert.equal(landing.expiry_target, "https://customers.example/landing");
  });

  test("the edit API changes the policy and clears the landing target when leaving landing", async () => {
    const link = await linkQueries.create({
      address: "edit-policy",
      target: "https://original.example",
      expiry_policy: "landing",
      expiry_target: "https://old-landing.example",
    });

    const req = createMockReq({
      params: { id: link.uuid },
      body: { expiry_policy: "410" },
      user: { id: 1, admin: true },
      isHTML: false,
    });
    const res = createMockRes();

    await linksHandler.edit(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.sentBody.expiry_policy, "410");
    const updated = await knex("links").where({ id: link.id }).first();
    assert.equal(updated.expiry_policy, "410");
    assert.equal(updated.expiry_target, null, "switching to 410 must drop the stale landing URL");
  });

  test("the edit API can set a landing policy and normalizes a protocol-less target", async () => {
    const link = await linkQueries.create({
      address: "edit-landing",
      target: "https://original.example",
      expiry_policy: "404",
    });

    const req = createMockReq({
      params: { id: link.uuid },
      body: { expiry_policy: "landing", expiry_target: "new-landing.example/page" },
      user: { id: 1, admin: true },
      isHTML: false,
    });
    const res = createMockRes();

    await linksHandler.edit(req, res);

    const updated = await knex("links").where({ id: link.id }).first();
    assert.equal(updated.expiry_policy, "landing");
    assert.equal(updated.expiry_target, "http://new-landing.example/page");
    assert.equal(res.sentBody.expiry_target, "http://new-landing.example/page");
  });

  test("validation accepts canonical policies and rejects unknown or incomplete landing config", async () => {
    const post = async body => {
      const response = await fetch(`${baseUrl}/__policy_check`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, json: await response.json() };
    };

    const ok404 = await post({ expiry_policy: "404" });
    assert.equal(ok404.status, 200);
    assert.equal(ok404.json.policy, "404");

    const aliasGone = await post({ expiry_policy: "gone" });
    assert.equal(aliasGone.status, 200);
    assert.equal(aliasGone.json.policy, "410", "aliases are canonicalized by the validator");

    const okLanding = await post({
      expiry_policy: "landing",
      expiry_target: "https://brand.example/landing",
    });
    assert.equal(okLanding.status, 200);
    assert.equal(okLanding.json.policy, "landing");

    const badPolicy = await post({ expiry_policy: "whatever" });
    assert.equal(badPolicy.status, 400);

    const landingWithoutTarget = await post({ expiry_policy: "landing" });
    assert.equal(landingWithoutTarget.status, 400);
  });

  test("an expired live landing-policy link redirects to the customer page immediately", async () => {
    await linkQueries.create({
      address: "live-landing",
      target: "https://original-target.example",
      expire_in: past(),
      expiry_policy: "landing",
      expiry_target: "https://customers.example/landing-page",
    });

    const { res } = await invokeRedirect("live-landing");
    assert.equal(res.redirectedTo, "https://customers.example/landing-page");

    const httpRes = await httpGet("live-landing");
    assert.equal(httpRes.status, 302);
    assert.equal(httpRes.headers.get("location"), "https://customers.example/landing-page");
  });

  test("an expired live 410 policy answers 410 as JSON and renders the gone page for HTML", async () => {
    await linkQueries.create({
      address: "live-gone",
      target: "https://original-target.example",
      expire_in: past(),
      expiry_policy: "410",
    });

    const apiReq = createMockReq({ address: "live-gone", isHTML: false });
    const apiRes = createMockRes();
    await linksHandler.redirect(apiReq, apiRes, () => {});
    assert.equal(apiRes.statusCode, 410);
    assert.equal(apiRes.jsonBody.status, 410);

    const htmlReq = createMockReq({ address: "live-gone", isHTML: true });
    const htmlRes = createMockRes();
    await linksHandler.redirect(htmlReq, htmlRes, () => {});
    assert.equal(htmlRes.statusCode, 410);
    assert.equal(htmlRes.rendered.view, "gone");

    const httpRes = await httpGet("live-gone", { headers: { accept: "application/json" } });
    assert.equal(httpRes.status, 410);
    const body = await httpRes.json();
    assert.equal(body.status, 410);
  });

  test("cleanup archives the fallback before freeing the address and the archive serves it", async () => {
    await linkQueries.create({
      address: "archived-landing",
      target: "https://old-original.example",
      expire_in: past(120_000),
      expiry_policy: "landing",
      expiry_target: "https://archived-customer.example/landing",
    });

    const result = await linkArchiveQueries.archiveExpiredLinks();
    assert.equal(result.archived, 1);

    assert.equal((await knex("links").where({ address: "archived-landing" })).length, 0,
      "the live row is deleted so the address is released");
    const archive = await knex("link_expiry_archives").where({ address: "archived-landing" }).first();
    assert.ok(archive, "the fallback snapshot is preserved");
    assert.equal(archive.expiry_policy, "landing");
    assert.equal(archive.expiry_target, "https://archived-customer.example/landing");
    assert.equal(archive.domain_id, null);

    const { res } = await invokeRedirect("archived-landing");
    assert.equal(res.redirectedTo, "https://archived-customer.example/landing");

    const httpRes = await httpGet("archived-landing");
    assert.equal(httpRes.status, 302);
    assert.equal(httpRes.headers.get("location"), "https://archived-customer.example/landing");
  });

  test("an archived 410 policy still returns 410 after the live row is gone", async () => {
    await linkQueries.create({
      address: "archived-gone",
      target: "https://old.example",
      expire_in: past(),
      expiry_policy: "410",
    });
    await linkArchiveQueries.archiveExpiredLinks();

    const httpRes = await httpGet("archived-gone", { headers: { accept: "application/json" } });
    assert.equal(httpRes.status, 410);
  });

  test("a new live link reusing an archived address is not affected by the old fallback", async () => {
    await linkQueries.create({
      address: "reused-address",
      target: "https://old-owner.example",
      expire_in: past(),
      expiry_policy: "landing",
      expiry_target: "https://old-owner-landing.example",
    });
    await linkArchiveQueries.archiveExpiredLinks();

    // The create endpoint's custom-address check reads the live links table,
    // so the archived row must not block the address from being reused.
    const liveAfterCleanup = await linkQueries.find({
      address: "reused-address",
      domain_id: null,
    });
    assert.equal(liveAfterCleanup, undefined, "the address is released from the live table");

    // The archive fallback serves the old owner while no live link exists.
    const beforeReuse = await invokeRedirect("reused-address");
    assert.equal(beforeReuse.res.redirectedTo, "https://old-owner-landing.example");

    // A brand-new link takes the same original address with a live future target.
    const fresh = await linkQueries.create({
      address: "reused-address",
      target: "https://new-owner.example/fresh",
      expire_in: future(3600_000),
      expiry_policy: "404",
    });
    assert.ok(fresh.id);

    const afterReuse = await invokeRedirect("reused-address");
    assert.equal(afterReuse.res.redirectedTo, "https://new-owner.example/fresh",
      "the live link must win over the archived fallback");

    const httpRes = await httpGet("reused-address");
    assert.equal(httpRes.status, 302);
    assert.equal(httpRes.headers.get("location"), "https://new-owner.example/fresh");

    // The old fallback record is still there, untouched by the new link.
    const archives = await knex("link_expiry_archives").where({ address: "reused-address" });
    assert.equal(archives.length, 1);
    assert.equal(archives[0].expiry_target, "https://old-owner-landing.example");
  });

  test("the fallback only matches the exact address and the original domain scope", async () => {
    await createDomain(knex, 7, "brand.example");
    await linkQueries.create({
      address: "scoped",
      target: "https://brand-target.example",
      domain_id: 7,
      expire_in: past(),
      expiry_policy: "410",
    });
    await linkArchiveQueries.archiveExpiredLinks();

    // Same address via the custom domain that owned the link -> archived 410.
    const brandReq = createMockReq({ address: "scoped", host: "brand.example", isHTML: false });
    const brandRes = createMockRes();
    await linksHandler.redirect(brandReq, brandRes, () => {});
    assert.equal(brandRes.statusCode, 410);

    // Same address via the default domain has no archive in that scope -> 404.
    const defaultReq = createMockReq({ address: "scoped", host: "localhost:3000", isHTML: false });
    const defaultRes = createMockRes();
    await linksHandler.redirect(defaultReq, defaultRes, () => {});
    assert.equal(defaultRes.redirectedTo, "/404");

    // A partial / different address must never match the archived one.
    const otherReq = createMockReq({ address: "scop", host: "brand.example" });
    const otherRes = createMockRes();
    await linksHandler.redirect(otherReq, otherRes, () => {});
    assert.equal(otherRes.redirectedTo, "/404");
  });

  test("a misconfigured landing policy without a target falls back to 404", async () => {
    await linkQueries.create({
      address: "landing-no-target",
      target: "https://original.example",
      expire_in: past(),
      expiry_policy: "landing",
      expiry_target: null,
    });

    const { res } = await invokeRedirect("landing-no-target");
    assert.equal(res.redirectedTo, "/404");
  });

  test("a non-expired link with a policy still redirects to its original target", async () => {
    await linkQueries.create({
      address: "still-live",
      target: "https://alive-target.example",
      expire_in: future(3600_000),
      expiry_policy: "landing",
      expiry_target: "https://should-not-use.example",
    });

    const { res } = await invokeRedirect("still-live");
    assert.equal(res.redirectedTo, "https://alive-target.example");
  });
});
