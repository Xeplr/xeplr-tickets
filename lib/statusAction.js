// ticket-status — THE WORKFLOW'S OWN STEP THAT KEEPS A TICKET'S STATUS TRUE.
//
// A kind's workflow (lib/kinds.js workflowOf) runs this after its approval
// and after the team's step, so the ticket says Approved / Rejected / Closed
// however that step was answered — in the app, or from a link in an email
// that resumed the run without ever passing through this package's routes.
//
// It runs inside the engine, with no request and no company around it: the
// ticket is read UNSCOPED by the id the case carries ({case.subjectId}), and
// what it writes is stamped with that ticket's own tenant columns.

var { generateId } = require('@xeplr/utils');
var models = require('./models');
var notify = require('./notify');

var EVENT_OF = { open: 'approved', rejected: 'rejected', closed: 'closed' };
// Once a ticket is over, a late step changes nothing.
var OVER = ['closed', 'rejected', 'withdrawn'];

/** The approval's answers as one line: "Looks fine" · "Not this quarter". */
function wordsOf(answers) {
  return (Array.isArray(answers) ? answers : []).map(function(a) { return a && a.comment ? String(a.comment) : ''; })
    .filter(Boolean).join('\n') || null;
}

/** Whoever decided: the last answer that says so. */
function deciderOf(answers, decision) {
  var list = (Array.isArray(answers) ? answers : []).filter(function(a) { return a && a.decision === decision; });
  return list.length ? list[list.length - 1].by || null : null;
}

async function setStatus(input) {
  var Ticket = models.Ticket;
  var ticket = await Ticket.unscopedQuery().findById(String(input.ticketId || ''));
  if (!ticket) return { changed: false, reason: 'no ticket "' + input.ticketId + '"' };
  var status = String(input.status || '');
  if (OVER.indexOf(ticket.status) > -1) return { changed: false, status: ticket.status };
  var now = new Date().toISOString();
  var patch = { status: status };
  if (status === 'closed' || status === 'rejected') patch.closedAt = now;
  // Approved: the team's clock starts now.
  var kind = require('./kinds').get(ticket.kind);
  if (status === 'open' && kind && kind.due) {
    patch.dueAt = new Date(Date.now() + kind.due.after * { minutes: 60000, hours: 3600000, days: 86400000 }[kind.due.unit]).toISOString();
  }
  await Ticket.unscopedQuery().findById(ticket.id).patch(patch);

  var event = EVENT_OF[status];
  // The team's Close writes its own message, with who and what they said
  // (lib/tickets.js close). Approval outcomes are only known here.
  if (event && status !== 'closed') {
    var decision = status === 'open' ? 'approved' : 'rejected';
    await models.TicketMessage.unscopedQuery().insert(Object.assign({
      id: generateId(), ticketId: ticket.id, kind: 'event', event: event,
      body: wordsOf(input.answers), byUserId: deciderOf(input.answers, decision), via: 'app'
    }, models.mtOf(ticket)));
  }
  // Closing tells the requester from lib/tickets.js close, with the team's words.
  if (event && status !== 'closed') await notify.tellRequester(Object.assign({}, ticket, patch), event, { body: wordsOf(input.answers) });
  return { changed: true, status: status };
}

module.exports = {
  name: 'ticket-status',
  description: 'Sets a ticket\'s status from its workflow (@xeplr/tickets). Made by the package; never picked in a designer.',
  requires: [],
  inputSchema: [
    { name: 'ticketId', type: 'string', required: true },
    { name: 'status', type: 'string', required: true, options: [{ value: 'open' }, { value: 'rejected' }, { value: 'closed' }] },
    { name: 'answers', type: 'array' },
    { name: 'by', type: 'object' }
  ],
  outputSchema: [{ name: 'changed', type: 'boolean' }, { name: 'status', type: 'string' }],
  execute: async function(ctx) {
    return setStatus((ctx && ctx.input) || {});
  },
  setStatus: setStatus,
  wordsOf: wordsOf
};
