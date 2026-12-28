// TICKETS — raising one, the lists, one ticket's page, and everything people
// do on it. Built on what the app already runs:
//
//   the details        @xeplr/factory records.save / get, in the kind's own table
//   who it waits for   a @xeplr/workflow-engine case (cases.start) — its
//                      approval step and its team's step are TASKS, so
//                      Take, Give to… and Approve are the engine's own
//                      tasks.claim / tasks.reassign / tasks.answer
//   the emails         notices (lib/notify.js), retried by the engine's sweep
//
// WHO MAY DO WHAT is decided here, on the ticket, and refused by name:
//   the person who raised it   sees it, replies, withdraws it
//   its team (holders of its   sees it, takes it, replies, writes notes,
//   role), the person given it gives it on, says "waiting on them", closes it
//   its approver               sees it, approves or rejects it
//   Super Admin, CompanyAdmin  everything in their company
// The routes' permission (tickets:use) only lets a person through the door.

var { generateId } = require('@xeplr/utils');
var models = require('./models');
var kinds = require('./kinds');
var notify = require('./notify');

var ADMINS = ['Super Admin', 'CompanyAdmin'];
var OVER = ['closed', 'rejected', 'withdrawn'];
var BODY_MAX = 20000;

var settings = { findApprover: null, people: null };

/**
 * configure({ findApprover, people })
 *   findApprover({ kind, user }) → { userId, email?, name? } | { email } | { role } — who
 *     approves for this person when a kind says approval: { by: 'manager' }
 *   people(q, { user }) → [{ id, name, email }] — who "Give to…" offers
 */
function configure(opts) {
  settings = Object.assign({ findApprover: null, people: null }, opts || {});
}

function engine() { return require('@xeplr/workflow-engine'); }
function factory() { return require('@xeplr/factory'); }

function fail(status, code, message) {
  var err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function rolesOf(user) { return user && Array.isArray(user.roles) ? user.roles : []; }
function isAdmin(user) { return rolesOf(user).some(function(r) { return ADMINS.indexOf(r) > -1; }); }
function nameOf(user) { return (user && (user.name || user.email)) || null; }
function text(v, max) { return String(v === undefined || v === null ? '' : v).trim().slice(0, max || 255); }

function needUser(user) {
  if (!user || !user.id) throw fail(401, 'SIGN_IN', 'Sign in to use tickets.');
}

function kindOf(key) {
  var kind = kinds.get(key);
  if (!kind) throw fail(404, 'TICKET_KIND_UNKNOWN', 'There is no kind of ticket called "' + key + '" here.');
  if (!kind.screen) throw fail(503, 'TICKETS_NOT_STARTED', 'Tickets are not ready yet: the app has not called tickets.start().');
  return kind;
}

// ── the tasks behind a ticket ─────────────────────────────────────────────

async function tasksOf(ticket) {
  if (!ticket.caseId) return [];
  return engine().db.model('WorkflowTask').query().where({ caseId: ticket.caseId }).orderBy('recordCreatedDate', 'asc');
}

function live(task) { return task && ['open', 'claimed'].indexOf(task.status) > -1; }

function handleTaskOf(tasks) {
  return tasks.filter(function(t) { return t.stepKey === 'handle' && live(t); }).slice(-1)[0] || null;
}

function myApprovalOf(tasks, user) {
  return tasks.filter(function(t) { return t.kind === 'approval' && live(t) && engine().tasks.isFor(t, user); })[0] || null;
}

// ── who may ───────────────────────────────────────────────────────────────

function isRequester(ticket, user) { return Boolean(user && ticket.requesterUserId && ticket.requesterUserId === user.id); }

function isTeam(ticket, user) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  if (ticket.assigneeUserId && ticket.assigneeUserId === user.id) return true;
  return Boolean(ticket.team) && rolesOf(user).indexOf(ticket.team) > -1;
}

function mayDo(ticket, user, tasks) {
  var over = OVER.indexOf(ticket.status) > -1;
  var team = isTeam(ticket, user);
  var handle = handleTaskOf(tasks);
  var approval = myApprovalOf(tasks, user);
  return {
    reply: !over && (team || isRequester(ticket, user)),
    note: !over && team,
    take: !over && team && Boolean(handle) && !(handle.status === 'claimed' && handle.claimedBy === user.id),
    give: !over && team && Boolean(handle),
    wait: !over && team && Boolean(handle),
    close: !over && team && Boolean(handle),
    approve: !over && Boolean(approval),
    withdraw: !over && (isRequester(ticket, user) || isAdmin(user)) && Boolean(ticket.caseId)
  };
}

async function load(id, user) {
  needUser(user);
  var ticket = await models.Ticket.query().findById(String(id || ''));
  if (!ticket) throw fail(404, 'TICKET_NOT_FOUND', 'No ticket "' + id + '".');
  var tasks = await tasksOf(ticket);
  var sees = isRequester(ticket, user) || isTeam(ticket, user) ||
    tasks.some(function(t) { return t.kind === 'approval' && engine().tasks.isFor(t, user); });
  // Not theirs to see: said as not found, so ids cannot be fished for.
  if (!sees) throw fail(404, 'TICKET_NOT_FOUND', 'No ticket "' + id + '".');
  return { ticket: ticket, tasks: tasks, may: mayDo(ticket, user, tasks) };
}

function refuseUnless(ok, message) {
  if (!ok) throw fail(403, 'NOT_YOURS', message);
}

async function say(ticket, entry, user) {
  var row = Object.assign({
    id: generateId(), ticketId: ticket.id, kind: entry.kind, event: entry.event || null,
    body: entry.body === undefined ? null : entry.body,
    byUserId: user ? user.id : null, byName: user ? nameOf(user) : null, via: 'app'
  }, models.mtOf(ticket));
  await models.TicketMessage.unscopedQuery().insert(row);
  await models.Ticket.query().findById(ticket.id).patch({ lastMessageAt: new Date().toISOString() });
  return row;
}

function dueFrom(kind) {
  if (!kind || !kind.due) return null;
  var unit = { minutes: 60000, hours: 3600000, days: 86400000 }[kind.due.unit];
  return new Date(Date.now() + kind.due.after * unit).toISOString();
}

// ── raising ───────────────────────────────────────────────────────────────

async function approversFor(kind, user) {
  if (!kind.approval) return null;
  if (kind.approval.role) return kind.approval.role;
  if (typeof settings.findApprover !== 'function') {
    throw fail(500, 'NO_APPROVER_FINDER', 'This kind is approved by the person\'s manager, but the app gave tickets no findApprover.');
  }
  var who = await settings.findApprover({ kind: kinds.shown(kind), user: user });
  if (who && who.userId) {
    if (String(who.userId) === String(user.id)) throw fail(400, 'NO_APPROVER', 'You cannot approve your own ticket, and nobody else approves for you. Ask an admin.');
    return 'user:' + who.userId;
  }
  if (who && who.email) return String(who.email).toLowerCase();
  if (who && who.role) return String(who.role);
  throw fail(400, 'NO_APPROVER', 'Nobody approves "' + kind.label + '" for you yet. Ask an admin to set your manager.');
}

/**
 * Raise a ticket: its details saved through the kind's form (every rule of
 * the form applies), the ticket written, its case started.
 * @param body { kind, values } — values.title is the form's first field ({ title } beside them is read too)
 */
async function raise(body, user) {
  needUser(user);
  body = body || {};
  var kind = kindOf(String(body.kind || ''));
  // The title is the form's first field (lib/kinds.js formOf).
  var values = Object.assign({}, body.values || {});
  if (body.title !== undefined && values.title === undefined) values.title = body.title;
  var title = text(values.title, 255);
  if (!title) {
    var e = fail(400, 'TITLE_REQUIRED', 'Give the ticket a title: one line saying what you need.');
    e.fields = [{ field: 'title', message: 'A title is needed.' }];
    throw e;
  }
  var approvers = await approversFor(kind, user);
  var record = await factory().stores().records.save(kind.screen, { values: values }, user);
  var ticket = await models.Ticket.query().insertAndFetch({
    id: generateId(), kind: kind.key, title: title, status: 'raised', recordId: String(record.id),
    team: kind.team, requesterUserId: String(user.id), requesterEmail: user.email ? String(user.email).toLowerCase() : null,
    requesterName: nameOf(user), lastMessageAt: new Date().toISOString()
  });
  var number = notify.numberOf(ticket, kinds);
  var started;
  try {
    started = await engine().cases.start({
      subjectType: 'ticket', subjectId: ticket.id, flowKey: kinds.flowKeyOf(kind),
      params: { title: number + ' · ' + title, ticketId: ticket.id, approvers: approvers }
    }, { user: user });
  } catch (err) {
    // No case, no ticket: nothing is left half-made for anyone to find.
    await models.Ticket.query().deleteById(ticket.id);
    await factory().stores().records.remove(kind.screen, record.id, user).catch(function() {});
    throw err;
  }
  var status = kind.approval ? 'to_approve' : 'open';
  await models.Ticket.query().findById(ticket.id).patch({
    caseId: started.case.id, runId: started.case.runId || null, status: status, dueAt: kind.approval ? null : dueFrom(kind)
  });
  await say(ticket, { kind: 'event', event: 'raised' }, user);
  var after = await models.Ticket.query().findById(ticket.id);
  await notify.tellRequester(after, 'raised', { next: kind.approval ? 'It is with ' + (kind.approval.role || 'your manager') + ' to approve first, then ' + kind.team + '.' : 'It went to ' + kind.team + '.' });
  return view(after, await tasksOf(after), user);
}

// ── reading ───────────────────────────────────────────────────────────────

var STATUS_WORDS = {
  raised: 'Raised', to_approve: 'To approve', open: 'Open', taken: 'Taken',
  waiting: 'Waiting on them', closed: 'Closed', rejected: 'Not approved', withdrawn: 'Withdrawn'
};

function row(ticket) {
  var kind = kinds.get(ticket.kind);
  return {
    id: ticket.id, number: notify.numberOf(ticket, kinds), kind: ticket.kind, kindLabel: kind ? kind.label : ticket.kind,
    title: ticket.title, status: ticket.status, statusWords: STATUS_WORDS[ticket.status] || ticket.status,
    team: ticket.team, requester: { userId: ticket.requesterUserId, name: ticket.requesterName, email: ticket.requesterEmail },
    assignee: ticket.assigneeUserId || ticket.assigneeName ? { userId: ticket.assigneeUserId, name: ticket.assigneeName, email: ticket.assigneeEmail } : null,
    dueAt: ticket.dueAt || null, waitingSince: ticket.waitingSince || null, closedAt: ticket.closedAt || null,
    raisedAt: ticket.recordCreatedDate, lastMessageAt: ticket.lastMessageAt || null
  };
}

var VIEWS = ['mine', 'me', 'teams', 'approve', 'all'];

/**
 * A list: `view` mine (raised by me) · me (given to me) · teams (my teams'
 * open ones) · approve (waiting for my approval) · all (admins: the company's).
 * `status` open (default: not over) | closed | any. With counts of each view.
 * `opts.onBuild`: the route's stopper, so leaving the page stops the queries in the database.
 */
// Not resultSize(): Objection runs its outer count on the pool, off the
// stopper's connection, so leaving the page would not stop it.
async function countOf(q) {
  var r = await q.count('* as total').first();
  return Number((r && r.total) || 0);
}

async function list(query, user, opts) {
  needUser(user);
  query = query || {};
  // The route's stopper (@xeplr/base-apis stoppable): every query below runs
  // on its one connection, cancelled in Postgres when the person leaves.
  var onBuild = opts && opts.onBuild;
  var viewName = VIEWS.indexOf(query.view) > -1 ? query.view : 'mine';
  var roles = rolesOf(user);
  var approving = await approvalCaseIds(user);
  var limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 200);
  var offset = Math.max(parseInt(query.offset, 10) || 0, 0);

  function scoped(name) {
    var q = models.Ticket.query();
    if (onBuild) q.context({ onBuild: onBuild });
    if (name === 'mine') q.where({ requesterUserId: String(user.id) });
    else if (name === 'me') q.where({ assigneeUserId: String(user.id) });
    else if (name === 'teams') {
      if (!isAdmin(user)) q.whereIn('team', roles.length ? roles : ['']);
    } else if (name === 'approve') q.whereIn('caseId', approving.length ? approving : ['']);
    else if (name === 'all' && !isAdmin(user)) q.whereRaw('1 = 0');
    var status = query.status || 'open';
    if (name === 'approve') q.where({ status: 'to_approve' });
    else if (status === 'open') q.whereNotIn('status', OVER);
    else if (status === 'closed') q.whereIn('status', OVER);
    if (query.kind) q.where({ kind: String(query.kind) });
    return q;
  }

  var q = scoped(viewName);
  var search = text(query.q, 100);
  if (search) {
    var n = /^[A-Za-z0-9]*-?(\d+)$/.exec(search);
    q.where(function(w) {
      w.whereRaw('"title" ILIKE ?', ['%' + search.replace(/[%_\\]/g, '\\$&') + '%']);
      if (n) w.orWhere({ number: Number(n[1]) });
    });
  }
  var total = await countOf(q.clone());
  var rows = await q.orderByRaw('"lastMessageAt" DESC NULLS LAST, "number" DESC').limit(limit).offset(offset);
  var counts = {};
  for (var i = 0; i < VIEWS.length; i++) {
    if (VIEWS[i] === 'all' && !isAdmin(user)) continue;
    counts[VIEWS[i]] = await countOf(scoped(VIEWS[i]));
  }
  return { view: viewName, total: total, counts: counts, tickets: rows.map(row) };
}

async function approvalCaseIds(user) {
  var mine = await engine().tasks.listMine(user, { limit: 200 });
  return mine.tasks.filter(function(t) { return t.kind === 'approval' && t.subject && t.subject.type === 'ticket'; })
    .map(function(t) { return t.subject.caseId; });
}

/** The kind's form's fields as label + value, for the ticket's page. */
async function detailsOf(ticket, user) {
  var kind = kinds.get(ticket.kind);
  if (!kind || !kind.screen || !ticket.recordId) return [];
  var s = factory().stores();
  var published = await s.screens.published(kind.screen);
  var record = await s.records.get(kind.screen, ticket.recordId, user).catch(function() { return null; });
  if (!published || !record) return [];
  // The title is the ticket's own heading, not a detail.
  var nodes = (published.document.nodes || []).filter(function(n) { return n.props && n.props.name && n.props.name !== 'title'; });
  return nodes.map(function(n) {
    var v = record[n.props.name];
    var options = n.props.data && Array.isArray(n.props.data.options) ? n.props.data.options : null;
    if (options && v !== null && v !== undefined && v !== '') {
      var ids = Array.isArray(v) ? v : String(v).split(',');
      v = ids.map(function(id) { var o = options.filter(function(x) { return String(x.id) === String(id).trim(); })[0]; return o ? o.name : id; }).join(', ');
    }
    if (v === true) v = 'Yes';
    if (v === false) v = 'No';
    return { name: n.props.name, label: n.props.label || n.props.name, value: v === null || v === undefined || v === '' ? null : v };
  }).filter(function(d) { return d.value !== null; });
}

async function view(ticket, tasks, user) {
  var messages = await models.TicketMessage.query().where({ ticketId: ticket.id }).orderBy('recordCreatedDate', 'asc');
  var team = isTeam(ticket, user);
  return Object.assign(row(ticket), {
    details: await detailsOf(ticket, user),
    // The requester never sees the team's notes.
    messages: messages.filter(function(m) { return m.kind !== 'note' || team; }).map(function(m) {
      return { id: m.id, kind: m.kind, event: m.event, body: m.body, by: { userId: m.byUserId, name: m.byName }, via: m.via, at: m.recordCreatedDate };
    }),
    waitingFor: tasks.filter(live).map(function(t) {
      return { id: t.id, step: t.stepKey, kind: t.kind, role: t.assigneeRole || null, userId: t.assigneeUserId || null,
        name: t.assigneeName || null, takenBy: t.claimedBy || null, dueAt: t.dueAt || null };
    }),
    may: mayDo(ticket, user, tasks)
  });
}

async function get(id, user) {
  var l = await load(id, user);
  return view(l.ticket, l.tasks, user);
}

// ── doing ─────────────────────────────────────────────────────────────────

async function fresh(id, user) {
  var l = await load(id, user);
  return view(l.ticket, l.tasks, user);
}

function bodyOf(v, what) {
  var b = String(v === undefined || v === null ? '' : v).trim();
  if (!b) throw fail(400, 'BODY_REQUIRED', 'Write ' + what + ' first.');
  if (b.length > BODY_MAX) throw fail(400, 'BODY_TOO_LONG', 'Keep it under ' + BODY_MAX + ' characters.');
  return b;
}

/** A reply: the requester sees it and is emailed. `wait`: the team waits for their answer. */
async function reply(id, body, user) {
  body = body || {};
  var l = await load(id, user);
  refuseUnless(l.may.reply, 'Only the person who raised this ticket, or its team, can reply.');
  var text_ = bodyOf(body.body, 'a reply');
  var t = l.ticket;
  var fromTeam = isTeam(t, user) && !isRequester(t, user);
  var msg = await say(t, { kind: 'reply', body: text_ }, user);
  var patch = {};
  if (fromTeam && body.wait) { patch.status = 'waiting'; patch.waitingSince = new Date().toISOString(); }
  // Their answer ends the wait.
  if (!fromTeam && t.status === 'waiting') { patch.status = t.assigneeUserId ? 'taken' : 'open'; patch.waitingSince = null; }
  if (Object.keys(patch).length) await models.Ticket.query().findById(t.id).patch(patch);
  var after = Object.assign({}, t, patch);
  if (fromTeam) {
    await notify.tellRequester(after, body.wait ? 'waiting' : 'reply', { body: text_, by: nameOf(user), key: msg.id });
  } else if (t.assigneeEmail) {
    await notify.tell(after, 'reply', [{ email: t.assigneeEmail, name: t.assigneeName }], { body: text_, by: nameOf(user), key: msg.id });
  }
  return fresh(id, user);
}

/** A note for the team: the requester never sees it, nobody is emailed. */
async function note(id, body, user) {
  var l = await load(id, user);
  refuseUnless(l.may.note, 'Only the ticket\'s team writes notes on it.');
  await say(l.ticket, { kind: 'note', body: bodyOf(body && body.body, 'a note') }, user);
  return fresh(id, user);
}

/** Approve or reject — the person's own approval task, answered by the engine. */
async function approve(id, body, user) {
  body = body || {};
  var l = await load(id, user);
  var task = myApprovalOf(l.tasks, user);
  refuseUnless(task && l.may.approve, 'This ticket is not waiting for your approval.');
  await engine().tasks.answer(task.id, { decision: body.decision, comment: body.comment }, user);
  return fresh(id, user);
}

/** Take it: the team's task, claimed — nobody else in the team answers it now. */
async function take(id, user) {
  var l = await load(id, user);
  refuseUnless(l.may.take, l.may.give ? 'You already have this ticket.' : 'Only the ticket\'s team can take it.');
  var handle = handleTaskOf(l.tasks);
  if (handle.status === 'claimed' && handle.claimedBy !== user.id) {
    throw fail(409, 'TICKET_TAKEN', 'Someone else has taken this ticket. They can give it to you.');
  }
  await engine().tasks.claim(handle.id, user);
  var patch = { status: 'taken', assigneeUserId: String(user.id), assigneeName: nameOf(user), assigneeEmail: user.email ? String(user.email).toLowerCase() : null };
  await models.Ticket.query().findById(l.ticket.id).patch(patch);
  var msg = await say(l.ticket, { kind: 'event', event: 'taken' }, user);
  await notify.tellRequester(Object.assign({}, l.ticket, patch), 'taken', { by: nameOf(user), key: msg.id });
  return fresh(id, user);
}

/**
 * Give it to someone else — a person ({ userId, name, email }) or a team
 * ({ role }) — with a reason. The engine's reassign moves the task.
 */
async function give(id, body, user) {
  body = body || {};
  var l = await load(id, user);
  refuseUnless(l.may.give, 'Only the ticket\'s team can give it to someone else.');
  var reason = text(body.reason, 1000);
  if (!reason) throw fail(400, 'REASON_REQUIRED', 'Say why you are giving it on.');
  var to = body.userId ? { userId: String(body.userId) } : (body.role ? { role: String(body.role) } : null);
  if (!to) throw fail(400, 'ASSIGNEE_REQUIRED', 'Say who gets it: a person or a team.');
  var handle = handleTaskOf(l.tasks);
  await engine().tasks.reassign(handle.id, to, { reason: reason, actor: user.id });
  var patch = to.userId
    ? { status: 'open', assigneeUserId: to.userId, assigneeName: text(body.name, 255) || null, assigneeEmail: body.email ? String(body.email).toLowerCase() : null }
    : { status: 'open', team: to.role, assigneeUserId: null, assigneeName: null, assigneeEmail: null };
  await models.Ticket.query().findById(l.ticket.id).patch(patch);
  await say(l.ticket, { kind: 'event', event: 'given', body: (to.userId ? (patch.assigneeName || 'Someone') : to.role) + ' — ' + reason }, user);
  var after = await models.Ticket.query().findById(l.ticket.id);
  if (after.assigneeEmail) await notify.tell(after, 'taken', [{ email: after.assigneeEmail, name: after.assigneeName }], { by: 'You', key: 'given-' + Date.now() });
  // The new holder must be able to see it, even when the giver no longer can.
  var stillSees = isRequester(after, user) || isTeam(after, user);
  return stillSees ? fresh(id, user) : row(after);
}

/**
 * Close it: the team's step answered with its one button. Who may close is
 * decided here (lib above); the engine, which checks the step's role, is
 * told the person acts for the ticket's team.
 */
async function close(id, body, user) {
  body = body || {};
  var l = await load(id, user);
  refuseUnless(l.may.close, 'Only the ticket\'s team can close it.');
  var handle = handleTaskOf(l.tasks);
  var said = body.body ? bodyOf(body.body, 'a note') : null;
  // The step was parked for the KIND's team (its assignTo), and the engine
  // checks that role even after the ticket was given to another team or a
  // person. This package has just decided this person may close it.
  var kind = kinds.get(l.ticket.kind);
  var stepRole = (kind && kind.team) || l.ticket.team || '';
  var forTeam = Object.assign({}, user, { roles: rolesOf(user).concat([String(stepRole)]).filter(Boolean) });
  await engine().flows.submitRun(handle.runId, { stepKey: 'handle', action: 'Close', note: said || undefined, values: {} }, { user: forTeam });
  await say(l.ticket, { kind: 'event', event: 'closed', body: said }, user);
  var after = await models.Ticket.query().findById(l.ticket.id);
  await notify.tellRequester(after, 'closed', { body: said, by: nameOf(user) });
  return fresh(id, user);
}

/** Taken back by the person who raised it (or an admin), with a reason. */
async function withdraw(id, body, user) {
  body = body || {};
  var l = await load(id, user);
  refuseUnless(l.may.withdraw, 'Only the person who raised this ticket can withdraw it.');
  var reason = text(body.reason, 1000);
  if (!reason) throw fail(400, 'REASON_REQUIRED', 'Say why you are withdrawing it.');
  await engine().cases.withdraw(l.ticket.caseId, { reason: reason }, { user: user, admin: isAdmin(user) });
  var patch = { status: 'withdrawn', closedAt: new Date().toISOString() };
  await models.Ticket.query().findById(l.ticket.id).patch(patch);
  await say(l.ticket, { kind: 'event', event: 'withdrawn', body: reason }, user);
  var after = Object.assign({}, l.ticket, patch);
  if (after.assigneeEmail) await notify.tell(after, 'withdrawn', [{ email: after.assigneeEmail, name: after.assigneeName }], { body: reason, by: nameOf(user) });
  return fresh(id, user);
}

/** Who "Give to…" offers: the app's people, and every team a kind names. */
async function people(q, user) {
  needUser(user);
  var found = typeof settings.people === 'function' ? await settings.people(text(q, 100), { user: user }) : [];
  var teams = Array.from(new Set(kinds.list().map(function(k) { return k.team; })));
  return {
    people: (Array.isArray(found) ? found : []).filter(function(p) { return p && p.id; }).slice(0, 50)
      .map(function(p) { return { id: String(p.id), name: p.name || p.email || String(p.id), email: p.email || null }; }),
    teams: teams
  };
}

module.exports = {
  configure: configure, raise: raise, list: list, get: get, reply: reply, note: note, approve: approve,
  take: take, give: give, close: close, withdraw: withdraw, people: people,
  STATUS_WORDS: STATUS_WORDS, VIEWS: VIEWS
};
