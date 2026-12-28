// The two tables (migrations/tickets_0001_tickets.sql), as @xeplr/db models:
// every query is the caller's company (and workspace) — another company's
// ticket is never found. The workflow's own steps, which run with no tenant
// around them, use unscopedQuery() by a ticket id the case itself carries.

var { BaseModel } = require('@xeplr/db');

// Declared so @xeplr/db fills who made and changed a row from the request.
var WHO = { recordCreatedBy: { type: ['string', 'null'] }, recordModifiedBy: { type: ['string', 'null'] } };

class Ticket extends BaseModel {
  static get tableName() { return 'tickets'; }
  static get jsonSchema() { return BaseModel.schema({ required: ['kind', 'title', 'status'], properties: Object.assign({}, WHO) }); }
}

class TicketMessage extends BaseModel {
  static get tableName() { return 'ticket_messages'; }
  static get jsonSchema() { return BaseModel.schema({ required: ['ticketId', 'kind'], properties: Object.assign({}, WHO) }); }
}

/** A row's tenant columns, to write a related row into the same company. */
function mtOf(row) {
  row = row || {};
  var out = {};
  ['mtId1', 'mtId2', 'mtId3', 'mtId4'].forEach(function(k) { if (row[k] !== undefined && row[k] !== null) out[k] = row[k]; });
  return out;
}

module.exports = { Ticket: Ticket, TicketMessage: TicketMessage, mtOf: mtOf };
