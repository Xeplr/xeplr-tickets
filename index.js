// @xeplr/tickets — requests people raise (a new database, a customer's
// problem, access to an app), routed to the team that handles them, approved
// first when the kind says so, and talked through to closed. Any kind, each
// registered in the app's code.
//
// Built on the app's own pieces: @xeplr/factory (each kind's form and its
// real table), @xeplr/workflow-engine (the case, approval, the team's task,
// reminders, the emails as notices) and @xeplr/db (tenancy).
//
// The host:
//   1. runs migrationsDir in its own database and authMigrationsDir in its
//      auth database (XEPLR_AUTH_MIGRATIONS);
//   2. registerType({ … }) for each kind, then configure({ findApprover?, people?, link? });
//   3. starts @xeplr/factory (init) and @xeplr/workflow-api, passing
//      deliverNotice: tickets.deliverNotice() for the emails;
//   4. await tickets.start() — publishes each kind's form, keeps its workflow;
//   5. mounts router({ requireApi }) under e.g. /api/tickets, with catalog
//      beside it (base-apis 3.3 routes { router, catalog }).

var path = require('path');
var kinds = require('./lib/kinds');
var tickets = require('./lib/tickets');
var notify = require('./lib/notify');
var routes = require('./lib/router');
var statusAction = require('./lib/statusAction');
var models = require('./lib/models');

/**
 * @param {object} [opts]
 * @param {Function} [opts.findApprover]  ({ kind, user }) → { userId, email?, name? } | { email } | { role }
 * @param {Function} [opts.people]        (q, { user }) → [{ id, name, email }] for "Give to…"
 * @param {Function} [opts.link]          (ticket) → the ticket's page, put in every email
 */
function configure(opts) {
  opts = opts || {};
  tickets.configure({ findApprover: opts.findApprover || null, people: opts.people || null });
  notify.configure({ link: opts.link || null });
}

/**
 * After @xeplr/factory's init() and the workflow engine have started: each
 * kind's form published (its table made), each kind's workflow kept.
 * @returns {{ kinds: string[], published: object }}
 */
async function start(opts) {
  opts = opts || {};
  var list = kinds.list();
  if (!list.length) throw new Error('@xeplr/tickets start(): no kinds — call registerType() for each before start().');
  var actions = require('@xeplr/actions');
  actions.register(statusAction);

  var model = await import('@xeplr/ui-factory/model');
  var documents = list.map(function(kind) { return kinds.formOf(kind, model); });
  var factory = require('@xeplr/factory');
  var published = await factory.publishScreens(documents, opts.user ? { user: opts.user } : undefined);
  (published.refused || []).forEach(function(r) {
    console.warn('[tickets] the form "' + r.id + '" was not updated: ' + r.reason);
  });

  var engine = require('@xeplr/workflow-engine');
  var { getMtConfig } = require('@xeplr/db');
  // With companies on, one workflow for every company (its '*' default);
  // each company's cases find it.
  var every = Boolean(getMtConfig().enabled);
  for (var i = 0; i < list.length; i++) {
    await engine.keepWorkflow(kinds.workflowOf(list[i], engine.flows), every ? { everyTenant: true } : undefined);
  }
  if (!engine.notices.isOn()) {
    console.warn('[tickets] no emails will be sent: pass deliverNotice: tickets.deliverNotice() to registerWorkflow.');
  }
  return { kinds: list.map(function(k) { return k.key; }), published: published };
}

module.exports = {
  registerType: kinds.registerType,
  configure: configure,
  start: start,
  router: routes.router,
  API: routes.API,
  catalog: require('./lib/catalog'),
  deliverNotice: notify.deliverNotice,

  // The kinds, as a browser is told them.
  kinds: function() { return kinds.list().map(kinds.shown); },

  // For a host's own code (a job, another screen): the same rules as the routes.
  raise: tickets.raise,
  list: tickets.list,
  get: tickets.get,
  reply: tickets.reply,
  note: tickets.note,
  approve: tickets.approve,
  take: tickets.take,
  give: tickets.give,
  close: tickets.close,
  withdraw: tickets.withdraw,
  STATUS_WORDS: tickets.STATUS_WORDS,

  Ticket: models.Ticket,
  TicketMessage: models.TicketMessage,
  statusAction: statusAction,

  migrationsDir: path.join(__dirname, 'migrations'),
  authMigrationsDir: path.join(__dirname, 'migrations-auth'),

  // Tests only: forget every registered kind.
  _reset: kinds.reset
};
