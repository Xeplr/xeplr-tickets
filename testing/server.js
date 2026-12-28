// A REAL TICKETS SERVER, for tests — this package's own and any screen's
// (@xeplr/ui-tickets runs its controllers against it). Everything is real: a
// Postgres app database (factory's tables, the kinds' own tables, tickets)
// and a workflow database, both made for the run and dropped after; the real
// @xeplr/factory and @xeplr/workflow-engine; a local SMTP server that keeps
// each mail whole. Who is signed in comes from x-test-* headers (as()).
//
//   var srv = await startTestServer()
//   if (srv.skip) return t.skip(srv.skip)          // no Postgres here: said, not hidden
//   await fetch(srv.base + '/tickets/kinds', { headers: srv.as('u_asha', ['Creator']) })
//   await srv.stop()
//
// Postgres from PG_HOST / PG_PORT / PG_USER / PG_PASSWORD when set (CI, the
// commit gate), else this machine's own as its user. Not for production: the
// routes trust the x-test-* headers.

var net = require('node:net');
var os = require('node:os');
var fs = require('node:fs');
var path = require('node:path');

/** Who is signed in, as the auth gate would put it on the request. */
function as(id, roles, extra) {
  return Object.assign({ 'x-test-user': id, 'x-test-roles': roles.join(','), 'x-test-email': id.replace('u_', '') + '@example.com', 'x-test-name': id.replace('u_', ''), 'x-company-id': 'c1' }, extra || {});
}

/** An SMTP server that keeps each message whole: { server, messages }. */
function smtpServer() {
  var messages = [];
  return new Promise(function(resolve) {
    var srv = net.createServer(function(socket) {
      var inData = false, buf = '';
      socket.write('220 test ESMTP\r\n');
      socket.on('data', function(chunk) {
        buf += String(chunk);
        var i;
        while ((i = buf.indexOf('\r\n')) !== -1) {
          var line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (inData) { if (line === '.') { inData = false; socket.write('250 queued\r\n'); } else messages[messages.length - 1] += line + '\n'; continue; }
          if (/^(EHLO|HELO)/i.test(line)) socket.write('250-test\r\n250 OK\r\n');
          else if (/^DATA/i.test(line)) { inData = true; messages.push(''); socket.write('354 go on\r\n'); }
          else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
          else socket.write('250 OK\r\n');
        }
      });
    });
    srv.listen(0, '127.0.0.1', function() { resolve({ server: srv, messages: messages }); });
  });
}

function subjectOf(msg) {
  var m = /^Subject: (.*)$/m.exec(msg);
  return m ? m[1] : '';
}

/** The two kinds the tests raise: a database (approved by IT Head, for DBA) and support (the manager approves). */
function exampleKinds(tickets) {
  tickets.registerType({
    key: 'db_request', label: 'New database', blurb: 'A database on one of our servers.', prefix: 'DB',
    fields: [
      { label: 'Database name', required: true, validation: { maxLength: 60 } },
      { label: 'Expected size', type: 'dropdown', options: ['Under 10 GB', '10 to 100 GB', 'More'] },
      { label: 'What is it for', type: 'textarea', required: true }
    ],
    approval: { role: 'IT Head' }, handledBy: { role: 'DBA' }, due: { after: 2, unit: 'days' }
  });
  tickets.registerType({
    key: 'support', label: 'Customer support', prefix: 'SUP',
    fields: [{ label: 'Customer email', type: 'email', required: true }, { label: 'What happened', type: 'textarea', required: true }],
    approval: { by: 'manager' }, handledBy: { role: 'Support' }
  });
  tickets.configure({
    findApprover: async function(ctx) { return ctx.user.id === 'u_sam' ? { userId: 'u_sam' } : { userId: 'u_ravi' }; },
    people: async function(q) { return [{ id: 'u_mira', name: 'Mira', email: 'mira@example.com' }].filter(function(p) { return !q || /mi/i.test(q); }); },
    link: function(t) { return 'https://app.example.com/tickets/' + t.id; }
  });
}

/**
 * @param {{ kinds?: (tickets) => void }} [opts] — registers the kinds and configure(); exampleKinds when left out
 * @returns {Promise<{ skip, base, knex, engine, smtp, tickets, as, stop }>}
 */
async function startTestServer(opts) {
  opts = opts || {};
  var express = require('express');
  var knexLib = require('knex');
  var STAMP = process.pid + '_' + Date.now();
  var APP_DB = 'xeplr_tickets_test_' + STAMP;
  var WF_DB = 'xeplr_tickets_wf_test_' + STAMP;
  var PG = process.env.PG_HOST
    ? { host: process.env.PG_HOST, port: Number(process.env.PG_PORT || 5432), user: process.env.PG_USER, password: process.env.PG_PASSWORD || '' }
    : { host: 'localhost', port: 5432, user: os.userInfo().username, password: '' };
  var out = { skip: null, as: as, subjectOf: subjectOf };
  var admin = knexLib({ client: 'pg', connection: Object.assign({}, PG, { database: 'postgres' }) });
  var knex, server, smtp;

  out.stop = async function() {
    if (server) await new Promise(function(r) { server.close(r); if (server.closeAllConnections) server.closeAllConnections(); });
    if (smtp) smtp.server.close();
    if (knex) await knex.destroy();
    try { await require('@xeplr/db').destroyAll(); } catch (e) { /* closed */ }
    if (!out.skip) {
      await admin.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [APP_DB]);
      await admin.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [WF_DB]);
    }
    await admin.destroy();
  };

  try { await admin.raw('SELECT 1'); } catch (err) { out.skip = 'no Postgres available (' + err.message + ')'; return out; }
  await admin.raw('CREATE DATABASE ??', [APP_DB]);
  knex = knexLib({ client: 'pg', connection: Object.assign({}, PG, { database: APP_DB }) });
  var dirs = [require('@xeplr/factory').migrationsDir, path.join(__dirname, '../migrations')];
  for (var d = 0; d < dirs.length; d++) {
    var files = fs.readdirSync(dirs[d]).filter(function(f) { return /\.sql$/.test(f); }).sort();
    for (var f = 0; f < files.length; f++) await knex.raw(fs.readFileSync(path.join(dirs[d], files[f]), 'utf8'));
  }

  process.env.XEPLR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-tickets-'));
  var db = require('@xeplr/db');
  db.registerApplication('xeplr-tickets-test');
  db.bindModels(knex);
  var utils = require('@xeplr/utils');
  smtp = await smtpServer();
  utils.configureEmail({ provider: 'smtp', smtp: { host: '127.0.0.1', port: smtp.server.address().port, secure: false, ignoreTLS: true, from: 'tickets@example.com' } });

  var tickets = require('..');
  var engine = require('@xeplr/workflow-engine');
  var quiet = console.log; console.log = function() {};
  try {
    await engine.startEngine({
      db: { name: WF_DB, connection: PG, connectionName: 'tickets_wf_test', mts: { l1: { name: 'companyId', header: 'x-company-id' } } },
      deliverNotice: tickets.deliverNotice({ send: function(to, subject, html, extra) { return utils.sendEmail(to, subject, html, null, null, extra); } })
    });
    await require('@xeplr/factory').init({ knex: knex });
    (opts.kinds || exampleKinds)(tickets);
    await tickets.start();
  } finally { console.log = quiet; }

  var app = express();
  app.use(express.json());
  app.use(function(req, res, next) {
    if (req.headers['x-test-user']) {
      req.user = { id: req.headers['x-test-user'], roles: String(req.headers['x-test-roles'] || '').split(',').filter(Boolean),
        email: req.headers['x-test-email'], name: req.headers['x-test-name'] };
    }
    next();
  });
  app.use(db.mtMiddleware());
  app.use('/tickets', tickets.router({ requireApi: function() { return function(req, res, next) { next(); }; } }));
  app.use(function(err, req, res, next) { res.status(err.status || 500).json({ message: err.message, code: err.code, fields: err.fields || err.errors }); });
  await new Promise(function(r) { server = app.listen(0, '127.0.0.1', r); });

  return Object.assign(out, {
    base: 'http://127.0.0.1:' + server.address().port,
    knex: knex, engine: engine, smtp: smtp, tickets: tickets, appDb: APP_DB, migrationsFile: path.join(__dirname, '../migrations/tickets_0001_tickets.sql')
  });
}

module.exports = { startTestServer: startTestServer, exampleKinds: exampleKinds, as: as, smtpServer: smtpServer, subjectOf: subjectOf };
