// THE EMAILS A TICKET SENDS — every one a workflow NOTICE, so none is lost.
//
// What happens on a ticket (raised, approved, taken, a reply, waiting on
// them, closed) is queued with @xeplr/workflow-engine's notices.queue as an
// event 'ticket'. The engine's sweep (the jobs clock, every minute) hands it
// to the host's deliverNotice, retries it when the mail server is down, and
// holds it while mail is not set up at all. The host passes ours:
//
//   registerWorkflow({ …, deliverNotice: tickets.deliverNotice({ send, others }) })
//
// `others` delivers the engine's own notices (a task given to someone, a
// reminder) when the app has a way to; without it they are said to have
// nobody to go to — never marked sent.
//
// The subject always carries the ticket's number in brackets — "[DB-1042]" —
// so a reply read from the mailbox (phase 2) finds its ticket.

var engine = null;
function workflow() {
  if (!engine) engine = require('@xeplr/workflow-engine');
  return engine;
}

var settings = { link: null };

/** configure({ link: (ticket) => url }) — the ticket's page, put in every email. */
function configure(opts) {
  settings = Object.assign({ link: null }, opts || {});
}

function numberOf(ticket, kinds) {
  var kind = kinds.get(ticket.kind);
  return (kind ? kind.prefix : 'T') + '-' + ticket.number;
}

// What each event says, to whom it is said. `t` = ticket, `w` = info.
var WORDS = {
  raised: function(t, w) { return { subject: 'Your ticket is raised: ' + t.title, lines: [w.next || ('It went to ' + (t.team || 'the team') + '.')] }; },
  approved: function(t, w) { return { subject: 'Approved: ' + t.title, lines: ['It is approved and with ' + (t.team || 'the team') + ' now.'].concat(w.body ? [w.body] : []) }; },
  rejected: function(t, w) { return { subject: 'Not approved: ' + t.title, lines: ['It was not approved.'].concat(w.body ? ['Reason: ' + w.body] : []) }; },
  taken: function(t, w) { return { subject: 'Being worked on: ' + t.title, lines: [(w.by || 'Someone in ' + (t.team || 'the team')) + ' is working on it.'] }; },
  reply: function(t, w) { return { subject: 'Reply: ' + t.title, lines: [(w.by || 'Someone') + ' wrote:', w.body || ''] }; },
  waiting: function(t, w) { return { subject: 'Waiting for your answer: ' + t.title, lines: [(w.by || 'The team') + ' needs your answer:', w.body || ''] }; },
  closed: function(t, w) { return { subject: 'Closed: ' + t.title, lines: ['It is closed' + (w.by ? ' by ' + w.by : '') + '.'].concat(w.body ? [w.body] : []) }; },
  withdrawn: function(t, w) { return { subject: 'Withdrawn: ' + t.title, lines: [(w.by || 'The requester') + ' took it back.'].concat(w.body ? ['Reason: ' + w.body] : []) }; }
};

/**
 * Queue one email about a ticket. `to`: [{ email, name? }]. Quietly nothing
 * when the host delivers no notices (the engine writes none then), or when
 * nobody has an address.
 */
async function tell(ticket, event, to, info) {
  var list = (to || []).filter(function(p) { return p && p.email; });
  if (!list.length || !WORDS[event]) return null;
  var kinds = require('./kinds');
  var kind = kinds.get(ticket.kind);
  var mt = { mtId1: ticket.mtId1 || null, mtId2: ticket.mtId2 || null, mtId3: ticket.mtId3 || null, mtId4: ticket.mtId4 || null };
  return workflow().notices.queue({
    event: 'ticket',
    runId: ticket.runId || null,
    caseId: ticket.caseId || null,
    to: list.map(function(p) { return { email: String(p.email).toLowerCase(), name: p.name || null }; }),
    info: Object.assign({}, info || {}, {
      ticketEvent: event,
      ticket: { id: ticket.id, number: numberOf(ticket, kinds), title: ticket.title, team: ticket.team || null, kind: kind ? kind.label : ticket.kind },
      link: settings.link ? settings.link(ticket) : null
    }),
    // One email per thing that happened: a message's id, or the event.
    key: String((info && info.key) || event),
    once: 'ticket-' + ticket.id,
    mt: mt
  });
}

/** Tell the person who raised it. */
function tellRequester(ticket, event, info) {
  return tell(ticket, event, [{ email: ticket.requesterEmail, name: ticket.requesterName }], info);
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
}

/** The email for one 'ticket' notice: { subject, html, text }. */
function emailOf(notice) {
  var info = notice.info || {};
  var t = info.ticket || {};
  var said = WORDS[info.ticketEvent](t, info);
  var subject = '[' + t.number + '] ' + said.subject;
  var lines = said.lines.filter(function(l) { return l !== null && l !== undefined; });
  var text = lines.join('\n\n') + (info.link ? '\n\nOpen it: ' + info.link : '') +
    '\n\n' + t.number + ' · ' + (t.kind || '') + '\nReply to this email or open the ticket to answer.';
  var html = '<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5">' +
    lines.map(function(l) { return '<p style="white-space:pre-line;margin:0 0 12px">' + escapeHtml(l) + '</p>'; }).join('') +
    (info.link ? '<p><a href="' + escapeHtml(info.link) + '">Open ' + escapeHtml(t.number) + '</a></p>' : '') +
    '<p style="color:#666;font-size:13px">' + escapeHtml(t.number + ' · ' + (t.kind || '')) + '</p></div>';
  return { subject: subject, html: html, text: text };
}

/**
 * The host's deliverNotice. `opts.send(to, subject, html, { text })` sends
 * one email (default: @xeplr/utils sendEmail, configured from the app's
 * email settings); `opts.others(notice)` delivers every notice that is not a
 * ticket's.
 */
function deliverNotice(opts) {
  opts = opts || {};
  return async function(notice) {
    if (!notice || notice.event !== 'ticket') {
      if (typeof opts.others === 'function') return opts.others(notice);
      return { nobody: true, reason: 'This app sends only tickets\' emails; nothing delivers "' + (notice && notice.event) + '" notices.' };
    }
    if (!WORDS[(notice.info || {}).ticketEvent]) return { nobody: true, reason: 'Unknown ticket event "' + (notice.info || {}).ticketEvent + '".' };
    var to = (notice.to || []).map(function(p) { return p && p.email; }).filter(Boolean);
    if (!to.length) return { nobody: true, reason: 'No address to send to.' };
    var send = opts.send;
    if (!send) {
      var utils = require('@xeplr/utils');
      if (!utils.emailConfigFromEnv()) {
        var held = new Error('Email is not set up in this app, so ticket emails wait until it is.');
        held.held = true;
        throw held;
      }
      send = function(list, subject, html, extra) { return utils.sendEmail(list, subject, html, null, null, extra); };
    }
    var mail = emailOf(notice);
    await send(to, mail.subject, mail.html, { text: mail.text });
    return { sentTo: to };
  };
}

module.exports = {
  configure: configure, tell: tell, tellRequester: tellRequester, deliverNotice: deliverNotice, emailOf: emailOf,
  numberOf: numberOf, WORDS: WORDS
};
