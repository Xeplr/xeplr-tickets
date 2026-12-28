// The catalog is exactly what the router serves (listed from the REAL router
// with @xeplr/auth's catalogCheck, never a hand-kept list), every label is a
// row in migrations-auth in the route's own group — and those rows, applied
// for real after @xeplr/auth's own migrations, reach a role besides Super
// Admin, and adding them again adds nothing. The last part needs a Postgres
// and is skipped, out loud, without one.
var test = require('node:test');
var assert = require('node:assert/strict');
var os = require('node:os');
var fs = require('node:fs');
var path = require('node:path');
var express = require('express');
var check = require('@xeplr/auth').catalogCheck;

check.recordRoutes(express);   // before the router is built
var routes = require('../lib/router');
var catalog = require('../lib/catalog');
var tickets = require('../index');

var OURS = path.join(__dirname, '../migrations-auth');

function allSql() {
  return fs.readdirSync(OURS).sort().map(function(f) { return fs.readFileSync(path.join(OURS, f), 'utf8'); }).join('\n');
}

function served() {
  var app = express();
  app.use(routes.router({ requireApi: function() { return function(req, res, next) { next(); }; } }));
  var listed = check.listRoutes(app);
  assert.deepEqual(listed.unknown || [], [], 'every router was built after recordRoutes');
  return listed.routes.map(function(r) { return r.method.toUpperCase() + ' ' + r.path; }).sort();
}

test('every route the router serves is in the catalog, and nothing else', function() {
  assert.deepEqual(catalog.routes.map(function(r) { return r.method + ' ' + r.path; }).sort(), served());
});

test('every route names a group the catalog declares; menus too', function() {
  var groups = new Set(catalog.groups);
  catalog.routes.concat(catalog.menus).forEach(function(r) { assert.ok(groups.has(r.group), (r.path || r.name) + ' → ' + r.group); });
  assert.equal(catalog.source, require('../package.json').name);
  assert.equal(tickets.catalog, catalog);
});

test('every label is a row in migrations-auth, in the route\'s own group, and every API name has one', function() {
  var sql = allSql();
  var rows = {};
  var re = /\('([^']+)',\s*'(tickets:[a-z]+)'\)/g, m;
  while ((m = re.exec(sql))) rows[m[1]] = m[2];
  catalog.routes.forEach(function(r) { assert.equal(rows[r.label], r.group, r.method + ' ' + r.path + ' → ' + r.label); });
  Object.keys(routes.API).forEach(function(k) { assert.ok(rows[routes.API[k]], routes.API[k] + ' has a row'); });
  assert.ok(sql.indexOf("'Tickets', 'tickets:use'") > -1, 'the menu row');
});

test('router() refuses to be built without requireApi', function() {
  assert.throws(function() { routes.router({}); }, /requireApi/);
});

test('applied for real: every row reaches a role besides Super Admin; a re-run adds nothing', async function(t) {
  var PG = process.env.PG_HOST
    ? { host: process.env.PG_HOST, port: Number(process.env.PG_PORT || 5432), user: process.env.PG_USER, password: process.env.PG_PASSWORD || '' }
    : { host: 'localhost', port: 5432, user: os.userInfo().username, password: '' };
  var { Client } = require('pg');
  var probe = new Client(Object.assign({}, PG, { database: 'postgres' }));
  try { await probe.connect(); } catch (err) { return t.skip('no Postgres available (' + err.message + ')'); }
  var DB = 'xeplr_tickets_auth_rows_test_' + process.pid + '_' + Date.now();
  var db = require('@xeplr/db');
  var AUTHS = path.join(path.dirname(require.resolve('@xeplr/auth/package.json')), 'migrations');
  process.env.AUTH_SUPER_ADMIN_EMAIL = process.env.AUTH_SUPER_ADMIN_EMAIL || 'admin@tickets.test';
  process.env.AUTH_SUPER_ADMIN_PASSWORD = process.env.AUTH_SUPER_ADMIN_PASSWORD || 'scratch-only-' + Date.now();
  var client = new Client(Object.assign({}, PG, { database: DB }));
  try {
    await db.ensureDatabaseFor(PG, DB);
    await db.resolveConfig('TICKETS_AUTH_ROWS_TEST', PG);
    var quiet = console.log; console.log = function() {};
    try { await db.sqlMigrator.up({ db: DB, dir: AUTHS, extDir: OURS, type: 'precede', connectionName: 'tickets_auth_rows_test' }); } finally { console.log = quiet; }
    await client.connect();
    var rows = (await client.query(
      'SELECT a.name, a."apiGroup", a."isPublic", array_remove(array_agg(r.name), NULL) AS roles FROM apis a ' +
      'LEFT JOIN "apisRolesMapping" m ON m."apiId" = a.id LEFT JOIN roles r ON r.id = m."roleId" ' +
      'WHERE a."apiGroup" LIKE \'tickets:%\' GROUP BY a.name, a."apiGroup", a."isPublic"')).rows;
    var byName = {};
    rows.forEach(function(r) { byName[r.name] = r; });
    assert.equal(rows.length, Object.keys(routes.API).length, 'one row per API name');
    var orphans = rows.filter(function(r) { return !r.isPublic && !r.roles.some(function(n) { return n !== 'Super Admin'; }); });
    assert.deepEqual(orphans.map(function(r) { return r.name; }), []);
    // @xeplr/auth's own roles (an app's CompanyAdmin / Creator rows join the same way).
    assert.ok(['Super Admin', 'Admin', 'Editor', 'Viewer'].every(function(role) { return byName['Raise a ticket'].roles.indexOf(role) > -1; }), 'everyone raises tickets: ' + byName['Raise a ticket'].roles);
    assert.ok(byName['Work on a ticket'].roles.indexOf('Admin') > -1 && byName['Work on a ticket'].roles.indexOf('Viewer') === -1, 'working on them is for staff: ' + byName['Work on a ticket'].roles);
    var menu = (await client.query('SELECT count(*)::int AS n FROM "menuRolesMapping" x JOIN menus m ON m.id = x."menuId" WHERE m.name = \'Tickets\'')).rows[0].n;
    assert.ok(menu >= 3, 'the Tickets menu reaches the roles');
    var count = async function() { return (await client.query('SELECT (SELECT count(*) FROM apis) + (SELECT count(*) FROM "apisRolesMapping") + (SELECT count(*) FROM "menuRolesMapping") AS n')).rows[0].n; };
    var before = await count();
    var files = fs.readdirSync(OURS).filter(function(x) { return /\.sql$/.test(x); }).sort();
    for (var i = 0; i < files.length; i++) await client.query(fs.readFileSync(path.join(OURS, files[i]), 'utf8'));
    assert.equal(await count(), before, 'running every file again adds nothing');
  } finally {
    await client.end().catch(function() {});
    await db.destroyAll().catch(function() {});
    await probe.query('DROP DATABASE IF EXISTS "' + DB + '" WITH (FORCE)').catch(function() {});
    await probe.end();
  }
});
