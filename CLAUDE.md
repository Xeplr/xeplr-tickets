# @xeplr/tickets — map

Tickets in an xeplr app: kinds registered in code, each with its form (factory, real table),
its workflow (approval → the team's step → closed, kept by key), a conversation, emails as workflow
notices. Screens are `@xeplr/ui-tickets`. Phase 2 (not here): customer portal, IMAP replies.

## Where things are
- `index.js` — `registerType`, `configure({ findApprover, people, link })`, `start()` (register `ticket-status` with actions → `formOf` per kind → factory `publishScreens` → `keepWorkflow(workflowOf(kind, engine.flows))`, `everyTenant` when companies are on), `router`, `catalog`, `deliverNotice`, the store functions, `migrationsDir`, `authMigrationsDir`
- `lib/kinds.js` — registry + checks (`registerType`), `formOf(kind, model)` (Title first, then the kind's fields; ui-factory `screensFromSpec`, entity `ticket <key>` → screen `ticket_<key>_edit`, table `ticket_<key>s`), `workflowOf(kind, flows)` (steps approve/rejected/approved/handle/closed; arrows via `flows.whenToCondition` = `output.<field>`), `flowKeyOf` (`ticket_<key>`), `shown`
- `lib/tickets.js` — everything a person does: `raise` (factory `records.save` → ticket row → `cases.start`, rolled back on failure), `list` (views mine/me/teams/approve/all + counts, `q` by title or number), `get`/`view` (`detailsOf`: published form's labels + record values; notes hidden from non-team), `reply` (wait → `waiting`; requester's answer ends it), `note`, `approve` (`tasks.answer`), `take` (`tasks.claim`), `give` (`tasks.reassign`), `close` (`flows.submitRun` action `Close`), `withdraw` (`cases.withdraw`), `people`; who may: `mayDo`, `isTeam`, `isRequester`, `load` (404 when not theirs)
- `lib/statusAction.js` — the `ticket-status` action the workflow runs: status (+ dueAt on approval, closedAt), the approval's event message, the requester's email. Unscoped by `{case.subjectId}`
- `lib/notify.js` — `tell` / `tellRequester` (engine `notices.queue`, event `ticket`, `info.ticketEvent`), `WORDS` per event, `emailOf` (subject `[DB-1042] …`), `deliverNotice({ send, others })` (held when email is not set up)
- `lib/models.js` — `Ticket`, `TicketMessage` (@xeplr/db BaseModel, tenant-scoped), `mtOf`
- `lib/router.js` — routes + `API` names, `statusOf` (ValidationError → 400, pg codes like factory); `GET /` runs `list` inside base-apis `stoppable` (its `onBuild` on every query); `lib/catalog.js` — every route with group + label
- `testing/server.js` — `startTestServer()`: the real server for tests (this package's and `@xeplr/ui-tickets`'), x-test-* sign-in, two example kinds
- `migrations/tickets_0001_tickets.sql` — `tickets`, `ticket_messages` (app DB); `migrations-auth/tickets_0001_access.sql` — menu `Tickets`, apis rows, role grants

## Flow
- Raise: `POST /raise` → `tickets.raise` → factory `records.save(kind.screen)` → `tickets` insert → `cases.start({ subjectType: 'ticket', flowKey: ticket_<key>, params: { title, approvers } })` → status to_approve/open → event message → `tellRequester('raised')`
- Approve: `POST /:id/approve` → `tasks.answer` → engine walks → `ticket-status` (open/rejected) → message + email
- Close: `POST /:id/close` → `flows.submitRun(runId, { stepKey: 'handle', action: 'Close' })` → `ticket-status closed` → close message + email

## To change X, edit Y
- A kind's settings → `lib/kinds.js` `registerType` (+ README "Use")
- What its workflow does → `lib/kinds.js` `workflowOf` (kept on every start: an upgrade changes running apps' workflows)
- Who may do what → `lib/tickets.js` `mayDo` / `isTeam` (+ README table)
- An email's words → `lib/notify.js` `WORDS`
- A new route → `lib/router.js` + `API` + `lib/catalog.js` + a NEW `migrations-auth/tickets_000N_*.sql` (test/catalog.test.js fails otherwise)
- A table change → a NEW `migrations/tickets_000N_*.sql`, IF NOT EXISTS

## Rules and traps
- A kind's `key` is stored on tickets and names its form, table and workflow: never rename one.
- The handle step is parked for the KIND's team (`assignTo`); after Give to… the engine still checks that role, so `close` passes the user with the kind's role added — this package has decided they may. Keep that check in `mayDo`.
- `ticket-status` runs with no request around it: unscoped by id, rows stamped with the ticket's own `mtOf`.
- Emails are notices: without `deliverNotice` passed to the engine none are written (start() warns). Never send mail directly from here.
- The kind's form is published as every tenant's (`publishScreens`): once someone edits it in Configure UI, `fields` in code no longer change it (factory rule).
- Notes never reach the requester (`view` filters); keep any new message kind out of their view unless it is for them.
- In `list`, count with `countOf` (`count('* as total')`), never Objection's `resultSize()`: it runs its outer count on the pool, off the stopper's connection, so leaving would not stop it.
- Times are `timestamptz` (audit columns too): plain `timestamp` shifted them by the server's zone offset.

## Test
`npm test` — `tickets.test.js` (on `testing/server.js`: real Postgres, app DB + workflow DB `xeplr_tickets_*_test_<pid>`, dropped after; factory + engine for real; a local SMTP server; everything over HTTP; a stopped list gone from `pg_stat_activity`), `catalog.test.js` (router == catalog; auth's migrations + ours applied for real), `kinds.test.js` (no DB). Postgres from `PG_*` or this machine's own; skipped, said, without one.
