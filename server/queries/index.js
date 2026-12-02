const domain = require("./domain.queries");
const visit = require("./visit.queries");
const link = require("./link.queries");
const linkArchive = require("./link-archive.queries");
const user = require("./user.queries");
const host = require("./host.queries");

module.exports = {
  domain,
  host,
  link,
  linkArchive,
  user,
  visit
};
