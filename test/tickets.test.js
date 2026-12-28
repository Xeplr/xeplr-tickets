// Tickets end to end, over HTTP, on the real pieces (testing/server.js): a
// real Postgres for the app's database and the workflow's, the real
// @xeplr/factory publishing each kind's form, the real @xeplr/workflow-engine
// running each kind's workflow, and a real SMTP conversation for the emails.
// Skipped, out loud, when there is no Postgres.

var { test, before, after } = require('node:test');
var assert = require('node:assert/strict');
var harness = require('../testing/server');

var srv, knex, base, smtp, skip = null;
var tickets, engine;
var as = harness.as;
var subjectOf = harness.subjectOf;
var ASHA = as('u_asha', ['Creator']);
var RAVI = as('u_ravi', ['IT Head']);
var MEERA = as('u_meera', ['DBA']);
var MIRA = as('u_mira', ['DBA']);
var SAM = as('u_sam', ['Support']);
var OTHER_CO = as('u_asha', ['Creator'], { 'x-company-id': 'c2' });

async function call(method, url, body, headers) {
  var res = await fetch(base + url, { method: method, headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(function() { return null; }) };
}

before(async function() {
  srv = await harness.startTestServer();
  if (srv.skip) { skip = srv.skip; return; }
  knex = srv.knex; base = srv.base; smtp = srv.smtp; tickets = srv.tickets; engine = srv.engine;
  // Twice: a re-run changes nothing.
  await knex.raw(require('node:fs').readFileSync(srv.migrationsFile, 'utf8'));
});

after(async function() {
  if (srv) await srv.stop();
});

var db1, sup1;

test('each kind is offered, with its form published and its own real table', async function(t) {
  if (skip) return t.skip(skip);
  var kinds = await call('GET', '/tickets/kinds', null, ASHA);
  assert.equal(kinds.status, 200);
  assert.deepEqual(kinds.body.kinds.map(function(k) { return k.key + ':' + k.team; }), ['db_request:DBA', 'support:Support']);
  assert.deepEqual(kinds.body.kinds[0].approval, { role: 'IT Head' });
  var form = await call('GET', '/tickets/kinds/db_request/form', null, ASHA);
  assert.equal(form.status, 200);
  assert.equal(form.body.document.id, 'ticket_db_request_edit');
  assert.ok(await knex.schema.hasColumn('ticket_db_requests', 'databaseName'), 'one column per field');
  assert.equal(form.body.document.nodes.filter(function(n) { return n.props && n.props.name; })[0].props.name, 'title', 'every form starts with the title');
  assert.equal((await call('GET', '/tickets/kinds/nope/form', null, ASHA)).status, 404);
});

test('raising one: the form\'s own rules, a title, then the ticket and its case', async function(t) {
  if (skip) return t.skip(skip);
  var noTitle = await call('POST', '/tickets/raise', { kind: 'db_request', values: { databaseName: 'x', whatIsItFor: 'y' } }, ASHA);
  assert.equal(noTitle.status, 400);
  assert.equal(noTitle.body.code, 'TITLE_REQUIRED');
  var missing = await call('POST', '/tickets/raise', { kind: 'db_request', title: 'Reporting DB', values: { databaseName: 'pune' } }, ASHA);
  assert.equal(missing.status, 400, 'the form\'s required field is required: ' + JSON.stringify(missing.body));
  assert.equal(await knex('tickets').count('* as n').first().then(function(r) { return Number(r.n); }), 0, 'nothing left half-made');

  var raised = await call('POST', '/tickets/raise', { kind: 'db_request',
    values: { title: 'Reporting DB for the Pune plant', databaseName: 'pune_reporting', expectedSize: 'under_10_gb', whatIsItFor: 'Plant dashboards' } }, ASHA);
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  db1 = raised.body;
  assert.match(db1.number, /^DB-\d+$/);
  assert.equal(db1.status, 'to_approve');
  assert.equal(db1.team, 'DBA');
  assert.deepEqual(db1.details.map(function(d) { return d.label + '=' + d.value; }), ['Database name=pune_reporting', 'Expected size=Under 10 GB', 'What is it for=Plant dashboards']);
  assert.equal(db1.messages[0].event, 'raised');
  assert.deepEqual(db1.waitingFor.map(function(w) { return w.kind + ':' + w.role; }), ['approval:IT Head']);
  assert.equal(db1.may.withdraw, true);
  assert.equal(db1.may.take, false, 'nothing to take before it is approved');
  var row = await knex('ticket_db_requests').where({ id: (await knex('tickets').where({ id: db1.id }).first()).recordId }).first();
  assert.equal(row.mtId1, 'c1', 'the details are the company\'s');
});

test('who sees it: the requester, its team, its approver — not another company, not others', async function(t) {
  if (skip) return t.skip(skip);
  var mine = await call('GET', '/tickets?view=mine', null, ASHA);
  assert.deepEqual(mine.body.tickets.map(function(x) { return x.id; }), [db1.id]);
  assert.equal(mine.body.counts.mine, 1);
  var approve = await call('GET', '/tickets?view=approve', null, RAVI);
  assert.deepEqual(approve.body.tickets.map(function(x) { return x.id; }), [db1.id]);
  assert.equal((await call('GET', '/tickets/' + db1.id, null, RAVI)).body.may.approve, true);
  assert.equal((await call('GET', '/tickets?view=teams', null, MEERA)).body.total, 1, 'the team sees it coming');
  assert.equal((await call('GET', '/tickets/' + db1.id, null, SAM)).status, 404, 'another team: not found');
  assert.equal((await call('GET', '/tickets/' + db1.id, null, OTHER_CO)).status, 404, 'another company: not found');
  assert.equal((await call('GET', '/tickets?view=mine', null, OTHER_CO)).body.total, 0);
  var found = await call('GET', '/tickets?view=mine&q=' + encodeURIComponent(db1.number), null, ASHA);
  assert.equal(found.body.total, 1, 'found by its number');
  assert.equal((await call('GET', '/tickets?view=all', null, ASHA)).body.total, 0, 'all: admins only');
});

test('approval: a reject needs a reason; approved, it goes to the team with its clock started', async function(t) {
  if (skip) return t.skip(skip);
  var notHis = await call('POST', '/tickets/' + db1.id + '/approve', { decision: 'approved' }, MEERA);
  assert.equal(notHis.status, 403);
  var noWhy = await call('POST', '/tickets/' + db1.id + '/approve', { decision: 'rejected' }, RAVI);
  assert.equal(noWhy.status, 400);
  assert.equal(noWhy.body.code, 'REASON_REQUIRED');
  var ok = await call('POST', '/tickets/' + db1.id + '/approve', { decision: 'approved', comment: 'Fine for Q1' }, RAVI);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  var now = await call('GET', '/tickets/' + db1.id, null, MEERA);
  assert.equal(now.body.status, 'open');
  assert.ok(now.body.dueAt, 'due two days from approval');
  var approvedMsg = now.body.messages.filter(function(m) { return m.event === 'approved'; })[0];
  assert.equal(approvedMsg.body, 'Fine for Q1');
  assert.equal(approvedMsg.by.userId, 'u_ravi');
  assert.deepEqual(now.body.waitingFor.map(function(w) { return w.step + ':' + w.role; }), ['handle:DBA']);
  assert.equal(now.body.may.take, true);
});

test('take: one person has it; another in the team is refused', async function(t) {
  if (skip) return t.skip(skip);
  var taken = await call('POST', '/tickets/' + db1.id + '/take', {}, MEERA);
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  assert.equal(taken.body.status, 'taken');
  assert.equal(taken.body.assignee.userId, 'u_meera');
  var again = await call('POST', '/tickets/' + db1.id + '/take', {}, MIRA);
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'TICKET_TAKEN');
  assert.equal((await call('GET', '/tickets?view=me', null, MEERA)).body.total, 1);
});

test('the conversation: a reply that waits, the answer ending the wait, notes kept from the requester', async function(t) {
  if (skip) return t.skip(skip);
  assert.equal((await call('POST', '/tickets/' + db1.id + '/reply', { body: '' }, MEERA)).body.code, 'BODY_REQUIRED');
  var asked = await call('POST', '/tickets/' + db1.id + '/reply', { body: 'Which server should it be on?', wait: true }, MEERA);
  assert.equal(asked.body.status, 'waiting');
  assert.ok(asked.body.waitingSince);
  await call('POST', '/tickets/' + db1.id + '/note', { body: 'pg-analytics-02 has room' }, MEERA);
  assert.equal((await call('POST', '/tickets/' + db1.id + '/note', { body: 'me too' }, ASHA)).status, 403, 'the requester writes no notes');
  var answered = await call('POST', '/tickets/' + db1.id + '/reply', { body: 'Any with room is fine.' }, ASHA);
  assert.equal(answered.body.status, 'taken', 'the answer ends the wait');
  assert.equal(answered.body.messages.some(function(m) { return m.kind === 'note'; }), false, 'Asha never sees the note');
  var team = await call('GET', '/tickets/' + db1.id, null, MEERA);
  assert.deepEqual(team.body.messages.map(function(m) { return m.kind + ':' + (m.event || ''); }),
    ['event:raised', 'event:approved', 'event:taken', 'reply:', 'note:', 'reply:']);
});

test('close: the team\'s step answered, the case done, the requester told', async function(t) {
  if (skip) return t.skip(skip);
  assert.equal((await call('POST', '/tickets/' + db1.id + '/close', {}, ASHA)).status, 403, 'the requester does not close it');
  var closed = await call('POST', '/tickets/' + db1.id + '/close', { body: 'Made pune_reporting on pg-analytics-02.' }, MEERA);
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.status, 'closed');
  assert.ok(closed.body.closedAt);
  assert.deepEqual(closed.body.may, { reply: false, note: false, take: false, give: false, wait: false, close: false, approve: false, withdraw: false });
  var row = await knex('tickets').where({ id: db1.id }).first();
  var c = await engine.db.conn()('workflow_cases').where({ id: row.caseId }).first();
  assert.equal(c.status, 'done');
  assert.equal((await call('GET', '/tickets?view=mine', null, ASHA)).body.total, 0, 'mine: open ones by default');
  assert.equal((await call('GET', '/tickets?view=mine&status=closed', null, ASHA)).body.total, 1);
});

test('the emails: one per step to the requester, each subject carrying the number', async function(t) {
  if (skip) return t.skip(skip);
  var swept = await engine.notices.sweep();
  var number = '[' + db1.number + ']';
  var subjects = smtp.messages.map(subjectOf).filter(function(s) { return s.indexOf(number) === 0; });
  // When it fails, say what the notices are doing: the quickest way to see why.
  var notices = await engine.db.conn()('workflow_notices').select('event', 'status', 'attempts', 'lastError', 'nextAttemptAt');
  assert.deepEqual(subjects.map(function(s) { return s.slice(number.length + 1).split(':')[0]; }).sort(),
    ['Approved', 'Being worked on', 'Closed', 'Reply', 'Waiting for your answer', 'Your ticket is raised'].sort(),
    JSON.stringify({ subjects: subjects, mails: smtp.messages.length, swept: swept, notices: notices }).slice(0, 3000));
  var waiting = smtp.messages.filter(function(m) { return /Waiting for your answer/.test(subjectOf(m)); })[0];
  assert.match(waiting, /To: asha@example\.com/);
  assert.match(waiting.replace(/=\n/g, ''), /Which server should it be on\?/);
  assert.match(waiting.replace(/=\n/g, '').replace(/=3D/g, '='), /https:\/\/app\.example\.com\/tickets\//);
  var meera = smtp.messages.filter(function(m) { return /To: meera@example\.com/.test(m); });
  assert.equal(meera.length, 1, 'Asha\'s reply reached the person who has it');
});

test('a kind approved by the manager: rejected with a reason, the requester told why', async function(t) {
  if (skip) return t.skip(skip);
  var raised = await call('POST', '/tickets/raise', { kind: 'support', title: 'Parcel not delivered', values: { customerEmail: 'r.mehta@example.com', whatHappened: 'Tracking says delivered' } }, ASHA);
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  sup1 = raised.body;
  assert.match(sup1.number, /^SUP-\d+$/);
  assert.deepEqual(sup1.waitingFor.map(function(w) { return w.userId; }), ['u_ravi'], 'the manager findApprover named');
  var self = await call('POST', '/tickets/raise', { kind: 'support', title: 'Mine', values: { customerEmail: 'a@example.com', whatHappened: 'x' } }, SAM);
  assert.equal(self.status, 400);
  assert.equal(self.body.code, 'NO_APPROVER');
  var no = await call('POST', '/tickets/' + sup1.id + '/approve', { decision: 'rejected', comment: 'Courier claim, not ours' }, RAVI);
  assert.equal(no.status, 200, JSON.stringify(no.body));
  var after = await call('GET', '/tickets/' + sup1.id, null, ASHA);
  assert.equal(after.body.status, 'rejected');
  assert.equal(after.body.statusWords, 'Not approved');
  await engine.notices.sweep();
  var mail = smtp.messages.filter(function(m) { return subjectOf(m).indexOf('[' + sup1.number + '] Not approved') === 0; })[0];
  assert.ok(mail, 'the requester is told');
  assert.match(mail, /Reason: Courier claim, not ours/);
});

test('give it on, to a person or a team; withdraw it, with a reason', async function(t) {
  if (skip) return t.skip(skip);
  var raised = (await call('POST', '/tickets/raise', { kind: 'db_request', title: 'Archive DB', values: { databaseName: 'archive', whatIsItFor: 'Old orders' } }, ASHA)).body;
  await call('POST', '/tickets/' + raised.id + '/approve', { decision: 'approved' }, RAVI);
  var who = await call('GET', '/tickets/people?q=mi', null, MEERA);
  assert.deepEqual(who.body, { people: [{ id: 'u_mira', name: 'Mira', email: 'mira@example.com' }], teams: ['DBA', 'Support'] });
  assert.equal((await call('POST', '/tickets/' + raised.id + '/give', { userId: 'u_mira' }, MEERA)).body.code, 'REASON_REQUIRED');
  var given = await call('POST', '/tickets/' + raised.id + '/give', { userId: 'u_mira', name: 'Mira', email: 'mira@example.com', reason: 'She runs archives' }, MEERA);
  assert.equal(given.status, 200, JSON.stringify(given.body));
  assert.equal(given.body.assignee.userId, 'u_mira');
  assert.equal((await call('GET', '/tickets?view=me', null, MIRA)).body.total, 1);
  var toTeam = await call('POST', '/tickets/' + raised.id + '/give', { role: 'Support', reason: 'Wrong team' }, MIRA);
  assert.equal(toTeam.status, 200, JSON.stringify(toTeam.body));
  assert.equal(toTeam.body.team, 'Support');
  var support = await call('GET', '/tickets/' + raised.id, null, SAM);
  assert.equal(support.body.may.close, true, 'the new team can close it');
  var closedBySupport = await call('POST', '/tickets/' + raised.id + '/close', {}, SAM);
  assert.equal(closedBySupport.status, 200, JSON.stringify(closedBySupport.body));
  assert.equal(closedBySupport.body.status, 'closed');

  var third = (await call('POST', '/tickets/raise', { kind: 'db_request', title: 'Test DB', values: { databaseName: 't', whatIsItFor: 'x' } }, ASHA)).body;
  assert.equal((await call('POST', '/tickets/' + third.id + '/withdraw', { reason: 'Not needed' }, RAVI)).status, 403, 'only the requester');
  assert.equal((await call('POST', '/tickets/' + third.id + '/withdraw', {}, ASHA)).body.code, 'REASON_REQUIRED');
  var gone = await call('POST', '/tickets/' + third.id + '/withdraw', { reason: 'Not needed after all' }, ASHA);
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal(gone.body.status, 'withdrawn');
  assert.equal((await call('GET', '/tickets?view=approve', null, RAVI)).body.total, 0, 'nothing left for Ravi to approve');
});

test('deliverNotice: mail not set up holds the email; others have nobody; a bad event is said', async function(t) {
  // No server needed: the package itself, Postgres or not.
  var deliverNotice = require('..').deliverNotice;
  var deliver = deliverNotice();
  var saved = process.env.SMTP_HOST;
  delete process.env.SMTP_HOST;
  delete process.env.EMAIL_PROVIDER;
  await assert.rejects(deliver({ event: 'ticket', to: [{ email: 'a@example.com' }], info: { ticketEvent: 'raised', ticket: { number: 'DB-1', title: 'x' } } }), function(err) { return err.held === true; });
  if (saved) process.env.SMTP_HOST = saved;
  assert.equal((await deliver({ event: 'assigned', to: [{ role: 'DBA' }] })).nobody, true);
  assert.equal((await deliver({ event: 'ticket', to: [], info: { ticketEvent: 'raised', ticket: {} } })).nobody, true);
  assert.equal((await deliver({ event: 'ticket', to: [{ email: 'a@example.com' }], info: { ticketEvent: 'bogus' } })).nobody, true);
  var passed = await deliverNotice({ others: function(n) { return { sentTo: ['x:' + n.event] }; } })({ event: 'reminder' });
  assert.deepEqual(passed, { sentTo: ['x:reminder'] });
});

test('a list nobody waits for stops in the database', async function(t) {
  if (skip) return t.skip(skip);
  // Hold the table, so the list's query waits in Postgres where we can see it.
  var trx = await knex.transaction();
  await trx.raw('LOCK TABLE "tickets" IN ACCESS EXCLUSIVE MODE');
  var stop = new AbortController();
  var asked = fetch(base + '/tickets?view=mine&q=pune', { headers: ASHA, signal: stop.signal }).catch(function(e) { return e; });
  function listing() {
    return knex.raw("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE '%from \"tickets\"%' AND query NOT ILIKE '%pg_stat_activity%' AND state = 'active'")
      .then(function(r) { return r.rows; });
  }
  var waited = Date.now();
  while (!(await listing()).length) {
    if (Date.now() - waited > 5000) { await trx.rollback(); assert.fail('the list never reached Postgres'); }
    await new Promise(function(r) { setTimeout(r, 25); });
  }
  // The person leaves: the request closes.
  stop.abort();
  assert.equal((await asked).name, 'AbortError');
  var gone = Date.now();
  while ((await listing()).length) {
    if (Date.now() - gone > 5000) { await trx.rollback(); assert.fail('the list kept running in Postgres after nobody waited'); }
    await new Promise(function(r) { setTimeout(r, 25); });
  }
  await trx.rollback();
  // And the connection went back clean: the next list answers.
  assert.equal((await call('GET', '/tickets', null, ASHA)).status, 200);
});
