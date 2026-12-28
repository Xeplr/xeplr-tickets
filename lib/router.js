// THE TICKETS' ROUTES — mounted where the host says (e.g. /api/tickets),
// behind its sign-in and company scope.
//
//   GET  /kinds              the kinds this app offers
//   GET  /kinds/:key/form    a kind's form (its published screen document)
//   POST /raise              { kind, values } (values.title: the form's first field) → the ticket
//   GET  /                   ?view=mine|me|teams|approve|all &status=open|closed|any &kind &q &limit &offset
//   GET  /people             ?q — who "Give to…" offers (the app's people + every kind's team)
//   GET  /:id                one ticket: details, conversation, who it waits for, what you may do
//   POST /:id/reply          { body, wait? }   the requester sees it, and is emailed
//   POST /:id/note           { body }          the team only
//   POST /:id/approve        { decision: approved|rejected, comment }
//   POST /:id/take
//   POST /:id/give           { userId, name, email } | { role }, reason
//   POST /:id/close          { body? }
//   POST /:id/withdraw       { reason }
//
// Each route checks its permission with the host's requireApi; the names are
// API below, inserted by migrations-auth/tickets_0001_access.sql. Who may act
// on WHICH ticket is lib/tickets.js's to say.

var express = require('express');
var tickets = require('./tickets');
var kinds = require('./kinds');
var models = require('./models');
var stoppable = require('@xeplr/base-apis').genericController.stoppable;
var LIST_TIMEOUT_MS = require('@xeplr/base-apis').genericController.LIST_TIMEOUT_MS;

var API = {
  kinds: 'List ticket kinds',
  raise: 'Raise a ticket',
  list: 'List tickets',
  open: 'Open a ticket',
  answer: 'Answer a ticket',
  work: 'Work on a ticket',
  withdraw: 'Withdraw a ticket'
};

// A refusal keeps its status; the kind's form's own refusals (a required
// field, a value too long) are the same ones @xeplr/factory answers with.
var PG_CONFLICT = ['23503', '23505'];
var PG_BAD = ['23502', '22P02', '22001', '22003'];

function statusOf(err) {
  if (!err) return 500;
  if (err.name === 'ValidationError') return 400;
  if (err.status) return err.status;
  if (PG_CONFLICT.indexOf(err.code) > -1) return 409;
  if (PG_BAD.indexOf(err.code) > -1) return 400;
  return 500;
}

function answer(fn) {
  return function(req, res, next) {
    Promise.resolve().then(function() { return fn(req, res); }).then(function(out) {
      if (!res.headersSent) res.json(out === undefined ? { ok: true } : out);
    }).catch(function(err) {
      if (res.headersSent) return;
      var status = statusOf(err);
      if (status < 500) {
        var body = { message: err.message, code: (err.name === 'ValidationError' ? 'FORM_INVALID' : err.code) || null };
        var fields = err.fields || err.details;
        if (fields) body.fields = fields;
        return res.status(status).json(body);
      }
      next(err);
    });
  };
}

/** @param {{ requireApi: (name: string) => Function }} opts */
function router(opts) {
  if (!opts || typeof opts.requireApi !== 'function') throw new Error('@xeplr/tickets router: pass { requireApi } — each route checks its permission');
  var need = opts.requireApi;
  var r = express.Router();

  r.get('/kinds', need(API.kinds), answer(function() {
    return { kinds: kinds.list().filter(function(k) { return k.screen; }).map(kinds.shown) };
  }));
  r.get('/kinds/:key/form', need(API.kinds), answer(async function(req) {
    var kind = kinds.get(req.params.key);
    if (!kind || !kind.screen) { var e = new Error('There is no kind of ticket called "' + req.params.key + '" here.'); e.status = 404; e.code = 'TICKET_KIND_UNKNOWN'; throw e; }
    var published = await require('@xeplr/factory').stores().screens.published(kind.screen);
    if (!published) { var p = new Error('The "' + kind.label + '" form is not published.'); p.status = 404; p.code = 'TICKET_FORM_MISSING'; throw p; }
    return { kind: kinds.shown(kind), document: published.document };
  }));
  r.post('/raise', need(API.raise), answer(function(req) { return tickets.raise(req.body, req.user); }));
  // The list searches every ticket a person can see: stoppable, so a search
  // nobody waits for any more (they left, or typed on) stops in the database.
  r.get('/', need(API.list), answer(async function(req, res) {
    var stopper = await stoppable(req, res, models.Ticket.knex(), LIST_TIMEOUT_MS);
    try { return await tickets.list(req.query, req.user, { onBuild: stopper.onBuild }); }
    finally { await stopper.release(); }
  }));
  r.get('/people', need(API.work), answer(function(req) { return tickets.people(req.query.q, req.user); }));
  r.get('/:id', need(API.open), answer(function(req) { return tickets.get(req.params.id, req.user); }));
  r.post('/:id/reply', need(API.answer), answer(function(req) { return tickets.reply(req.params.id, req.body, req.user); }));
  r.post('/:id/note', need(API.work), answer(function(req) { return tickets.note(req.params.id, req.body, req.user); }));
  r.post('/:id/approve', need(API.answer), answer(function(req) { return tickets.approve(req.params.id, req.body, req.user); }));
  r.post('/:id/take', need(API.work), answer(function(req) { return tickets.take(req.params.id, req.user); }));
  r.post('/:id/give', need(API.work), answer(function(req) { return tickets.give(req.params.id, req.body, req.user); }));
  r.post('/:id/close', need(API.work), answer(function(req) { return tickets.close(req.params.id, req.body, req.user); }));
  r.post('/:id/withdraw', need(API.withdraw), answer(function(req) { return tickets.withdraw(req.params.id, req.body, req.user); }));
  return r;
}

module.exports = { router: router, API: API };
