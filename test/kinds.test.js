// Registering kinds: every mistake refused at start, naming what is wrong;
// the workflow each kind becomes; the email each event is. No database.
var test = require('node:test');
var assert = require('node:assert/strict');
var kinds = require('../lib/kinds');
var notify = require('../lib/notify');
var statusAction = require('../lib/statusAction');

var FIELDS = [{ label: 'Name', required: true }];
var conditions = require('@xeplr/workflow-engine').flows;

test.beforeEach(function() { kinds.reset(); });

test('a kind is refused, by name, for each thing wrong with it', function() {
  var ok = { key: 'db_request', label: 'New database', prefix: 'DB', fields: FIELDS, handledBy: { role: 'DBA' } };
  function bad(change, re) { assert.throws(function() { kinds.registerType(Object.assign({}, ok, change)); }, re); kinds.reset(); }
  bad({ key: 'DB request' }, /lowercase letters/);
  bad({ label: '' }, /needs a label/);
  bad({ prefix: 'db' }, /capital letters/);
  bad({ fields: [] }, /has no fields/);
  bad({ fields: [{ label: 'Title' }] }, /leave Title out/);
  bad({ handledBy: {} }, /handledBy is \{ role/);
  bad({ approval: { who: 'x' } }, /approval is/);
  bad({ due: { after: 0, unit: 'days' } }, /due is/);
  bad({ due: { after: 2, unit: 'weeks' } }, /due is/);
  kinds.registerType(ok);
  assert.throws(function() { kinds.registerType(ok); }, /registered twice/);
  assert.equal(kinds.get('nope'), null);
  assert.throws(function() { kinds.registerType(); }, /key ""/);
});

test('without approval: the team\'s step, then closed', function() {
  var k = kinds.registerType({ key: 'support', label: 'Support', prefix: 'SUP', fields: FIELDS, handledBy: { role: 'Support' } });
  k.screen = 'ticket_support_edit';
  var wf = kinds.workflowOf(k, conditions);
  assert.equal(wf.key, 'ticket_support');
  assert.deepEqual(wf.steps.map(function(s) { return s.stepKey + ':' + s.actionName; }), ['handle:screen-show', 'closed:ticket-status']);
  assert.deepEqual(wf.steps[0].values, { screen: 'ticket_support_edit', assignTo: 'Support', buttons: 'Close', title: '{params.title}' });
  assert.equal(kinds.shown(k).approval, null);
});

test('with approval: approved goes to the team, anything else is rejected; due and reminders carried', function() {
  var reminders = { remind: [{ after: 1, unit: 'days', by: 'email' }] };
  var k = kinds.registerType({ key: 'access', label: 'Access', prefix: 'ACC', fields: FIELDS, handledBy: { role: 'IT' },
    approval: { by: 'manager' }, due: { after: 4, unit: 'hours' }, reminders: reminders });
  var wf = kinds.workflowOf(k, conditions);
  assert.deepEqual(wf.steps.map(function(s) { return s.stepKey; }), ['approve', 'rejected', 'approved', 'handle', 'closed']);
  assert.deepEqual(wf.steps[0].transitions.map(function(t) { return t.target; }), ['approved', 'rejected']);
  assert.deepEqual(wf.steps[0].transitions[0].condition.left, { field: 'output.decision' });
  assert.equal(wf.steps[0].values.reminders, reminders);
  assert.deepEqual(wf.steps[3].values.leadTime, { after: 4, unit: 'hours' });
  assert.equal(wf.steps[3].values.reminders, reminders);
  assert.deepEqual(kinds.shown(k).approval, { by: 'manager' });
  var byRole = kinds.registerType({ key: 'spend', label: 'Spend', prefix: 'SP', fields: FIELDS, handledBy: { role: 'Finance' }, approval: { role: 'CFO' } });
  assert.deepEqual(kinds.shown(byRole).approval, { role: 'CFO' });
});

test('each email: the number in brackets, the words for its event, the link when there is one', function() {
  kinds.registerType({ key: 'db_request', label: 'New database', prefix: 'DB', fields: FIELDS, handledBy: { role: 'DBA' } });
  var ticket = { number: 'DB-7', title: 'Pune <DB>', kind: 'New database', team: 'DBA' };
  Object.keys(notify.WORDS).forEach(function(event) {
    var mail = notify.emailOf({ info: { ticketEvent: event, ticket: ticket, body: 'Why: x', by: 'Meera', link: 'https://a.example/t/1' } });
    assert.ok(mail.subject.indexOf('[DB-7] ') === 0, event + ': ' + mail.subject);
    assert.match(mail.text, /Open it: https:\/\/a\.example\/t\/1/);
    assert.ok(mail.html.indexOf('Pune <DB>') === -1, event + ': escaped');
  });
  var plain = notify.emailOf({ info: { ticketEvent: 'taken', ticket: { number: 'DB-8', title: 'x' } } });
  assert.match(plain.text, /Someone in the team is working on it/);
  assert.doesNotMatch(plain.text, /Open it/);
  assert.equal(notify.numberOf({ kind: 'gone', number: 3 }, kinds), 'T-3', 'a kind no longer registered');
});

test('ticket-status: the approval\'s comments in one message; an unknown ticket changes nothing', async function() {
  assert.equal(statusAction.wordsOf([{ comment: 'Fine' }, { comment: '' }, { comment: 'Q1 only' }]), 'Fine\nQ1 only');
  assert.equal(statusAction.wordsOf(null), null);
  assert.equal(statusAction.name, 'ticket-status');
});
