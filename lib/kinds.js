// THE KINDS OF TICKET AN APP OFFERS — registered in the app's code:
//
//   tickets.registerType({
//     key: 'db_request',              // never renamed: stored on every ticket
//     label: 'New database',
//     blurb: 'A database on one of our servers.',
//     prefix: 'DB',                   // DB-1042
//     fields: [ … ],                  // an entity spec's fields (@xeplr/ui-factory AUTHORING.md)
//     approval: { role: 'IT Head' }   // or { by: 'manager' }: the host's findApprover answers
//     handledBy: { role: 'DBA' },     // a team is a role
//     due: { after: 2, unit: 'days' },
//     reminders: { … }                // the workflow's reminders, as on any step
//   })
//
// From each kind, at start (index.js start()):
//   - its FORM: the fields made into a screen by @xeplr/ui-factory's own
//     screensFromSpec and published by @xeplr/factory, which makes its REAL
//     table (ticket_db_requests, one column per field) — formOf()
//   - its WORKFLOW: approval (if any) → the team's step → closed, kept by key
//     with @xeplr/workflow-engine's keepWorkflow — workflowOf()

var KEY_RE = /^[a-z][a-z0-9_]{0,40}$/;
var PREFIX_RE = /^[A-Z][A-Z0-9]{0,7}$/;
var UNITS = ['minutes', 'hours', 'days'];

var registered = [];

function refuse(message) {
  var err = new Error('@xeplr/tickets registerType: ' + message);
  err.code = 'TICKET_TYPE_INVALID';
  return err;
}

function roleOf(v, what) {
  var role = v && typeof v === 'object' ? String(v.role == null ? '' : v.role).trim() : '';
  if (!role) throw refuse(what + ' is { role: \'<the role\'s name>\' }.');
  return role;
}

function checkDue(due, key) {
  if (due === undefined || due === null) return null;
  var after = Number(due.after);
  if (!(after > 0) || UNITS.indexOf(due.unit) === -1) throw refuse('"' + key + '": due is { after: a number above 0, unit: minutes | hours | days }.');
  return { after: after, unit: due.unit };
}

function checkApproval(a, key) {
  if (a === undefined || a === null || a === false) return null;
  if (a && a.by === 'manager') return { by: 'manager' };
  if (a && a.role) return { role: roleOf(a, '"' + key + '": approval') };
  throw refuse('"' + key + '": approval is { role: \'IT Head\' } or { by: \'manager\' }.');
}

/** Check a kind and keep it. Throws naming what is wrong — at start, not at the first ticket. */
function registerType(def) {
  def = def || {};
  var key = String(def.key == null ? '' : def.key).trim();
  if (!KEY_RE.test(key)) throw refuse('key "' + key + '" — lowercase letters, digits and _, starting with a letter, e.g. "db_request".');
  if (registered.some(function(k) { return k.key === key; })) throw refuse('"' + key + '" is registered twice.');
  var label = String(def.label == null ? '' : def.label).trim();
  if (!label) throw refuse('"' + key + '" needs a label — what people pick, e.g. "New database".');
  var prefix = String(def.prefix == null ? '' : def.prefix).trim();
  if (!PREFIX_RE.test(prefix)) throw refuse('"' + key + '": prefix "' + prefix + '" — capital letters and digits, up to 8, e.g. "DB".');
  if (!Array.isArray(def.fields) || !def.fields.length) throw refuse('"' + key + '" has no fields — what the person raising it fills in.');
  if (def.fields.some(function(f) { return f && /^title$/i.test(String(f.label || '').trim()); })) {
    throw refuse('"' + key + '": leave Title out of fields — every ticket\'s form starts with it.');
  }
  var kind = {
    key: key,
    label: label,
    blurb: def.blurb ? String(def.blurb) : '',
    prefix: prefix,
    fields: def.fields,
    approval: checkApproval(def.approval, key),
    team: roleOf(def.handledBy, '"' + key + '": handledBy'),
    due: checkDue(def.due, key),
    reminders: def.reminders || null,
    // Filled at start, from @xeplr/ui-factory's entity names.
    screen: null,
    table: null
  };
  registered.push(kind);
  return kind;
}

function list() { return registered.slice(); }

function get(key) {
  return registered.filter(function(k) { return k.key === key; })[0] || null;
}

function reset() { registered = []; }

/** The entity the kind's form is made from: "ticket db request" → screen ticket_db_request_edit, table ticket_db_requests. */
function entityOf(kind) {
  return 'ticket ' + kind.key.replace(/_/g, ' ');
}

/**
 * The kind's form, made by @xeplr/ui-factory (model = its `/model` module):
 * Title, then the kind's fields; the edit screen only — the ticket page
 * shows its values, nobody lists them.
 */
// Every kind's form starts with the ticket's title: one Save checks it with
// the form's other rules, and the kind's table keeps it beside the details.
var TITLE = { label: 'Title', required: true, validation: { maxLength: 200 }, width: 'full' };

function formOf(kind, model) {
  var made = model.screensFromSpec({ entity: entityOf(kind), fields: [TITLE].concat(kind.fields) });
  kind.screen = made.edit.id;
  kind.table = made.edit.source;
  return made.edit;
}

function flowKeyOf(kind) { return 'ticket_' + kind.key; }

/**
 * The kind's workflow, for keepWorkflow. `conditions` is the engine's flows
 * (whenToCondition: a field of the step's output), so an arrow is written the way the runner reads it.
 *
 *   approve (approval)  → approved: 'approved' · else: 'rejected'
 *   rejected            ticket-status rejected → end
 *   approved            ticket-status open → handle
 *   handle (screen-show for the team; Close is its one button) → closed
 *   closed              ticket-status closed → end
 *
 * The ticket-status steps (lib/statusAction.js) keep the ticket's status true
 * however the step was answered: in the app, or from an email's link.
 */
function workflowOf(kind, conditions) {
  var id = '{case.subjectId}';
  var steps = [];
  if (kind.approval) {
    steps.push({
      stepKey: 'approve', name: 'Approve', actionName: 'approval',
      values: Object.assign({ approvers: '{params.approvers}', title: '{params.title}' }, kind.reminders ? { reminders: kind.reminders } : {}),
      transitions: [
        { condition: conditions.whenToCondition({ field: 'decision', op: '=', value: 'approved' }, 'approve'), target: 'approved' },
        { condition: null, target: 'rejected' }
      ]
    });
    steps.push({ stepKey: 'rejected', name: 'Rejected', actionName: 'ticket-status',
      values: { ticketId: id, status: 'rejected', answers: '{steps.approve.output.answers}' },
      transitions: [{ condition: null, target: 'end_success' }] });
    steps.push({ stepKey: 'approved', name: 'Approved', actionName: 'ticket-status',
      values: { ticketId: id, status: 'open', answers: '{steps.approve.output.answers}' },
      transitions: [{ condition: null, target: 'handle' }] });
  }
  var handle = { screen: kind.screen, assignTo: kind.team, buttons: 'Close', title: '{params.title}' };
  if (kind.due) handle.leadTime = kind.due;
  if (kind.reminders) handle.reminders = kind.reminders;
  steps.push({ stepKey: 'handle', name: 'Handle', actionName: 'screen-show', values: handle,
    transitions: [{ condition: null, target: 'closed' }] });
  steps.push({ stepKey: 'closed', name: 'Closed', actionName: 'ticket-status',
    values: { ticketId: id, status: 'closed', by: '{steps.handle.output}' },
    transitions: [{ condition: null, target: 'end_success' }] });
  return {
    key: flowKeyOf(kind),
    name: 'Ticket: ' + kind.label,
    description: 'Made by @xeplr/tickets from the "' + kind.key + '" kind registered in the app\'s code.',
    steps: steps
  };
}

/** What a browser is told about a kind. */
function shown(kind) {
  return {
    key: kind.key, label: kind.label, blurb: kind.blurb, prefix: kind.prefix, team: kind.team,
    approval: kind.approval ? (kind.approval.by === 'manager' ? { by: 'manager' } : { role: kind.approval.role }) : null,
    due: kind.due, screen: kind.screen
  };
}

module.exports = {
  registerType: registerType, list: list, get: get, reset: reset,
  formOf: formOf, workflowOf: workflowOf, flowKeyOf: flowKeyOf, entityOf: entityOf, shown: shown
};
