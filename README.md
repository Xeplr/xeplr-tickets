# @xeplr/tickets

Requests people raise in an xeplr app, such as a new database, a customer's problem or access to an app. Each ticket goes to the team that handles its kind. It is approved first when the kind says so, then talked through to closed, with an email to the person who raised it at every step.

You register each kind in the app's code: its fields, who approves it and which team handles it. Every app keeps its own kinds and its own tickets. BI's database requests and CRM's support tickets are two separate mounts, each in its own app's database, with each app's own screens (`@xeplr/ui-tickets`).

It is built on parts the app already runs:

| Part | Built with |
|---|---|
| The kind's form, and its **real table** (one column per field) | `@xeplr/factory` and `@xeplr/ui-factory` (`screensFromSpec`, `publishScreens`) |
| Who the ticket waits for: approval, the team's step, due dates, reminders | a `@xeplr/workflow-engine` **case** with its tasks |
| Take it, Give to…, Approve | the engine's own `tasks.claim`, `tasks.reassign`, `tasks.answer` |
| The emails, retried until sent | workflow **notices**, delivered by `deliverNotice()` |
| Tenancy | `@xeplr/db` (another company's ticket is never found) |

## Install

```sh
npm install @xeplr/tickets
```

Peers the app already has: `@xeplr/actions`, `@xeplr/base-apis` 3.3.1+, `@xeplr/db`, `@xeplr/factory`, `@xeplr/ui-factory`, `@xeplr/workflow-engine` 5.13+, `express`.

To send the emails, the app also needs `nodemailer`, `@xeplr/utils`' optional peer. Without it every email waits, retried, with the reason on the notice.

The screens are [`@xeplr/ui-tickets`](https://www.npmjs.com/package/@xeplr/ui-tickets).

## Use

```js
var tickets = require('@xeplr/tickets')

// 1. Kinds, in code. `fields` is an entity spec's fields (@xeplr/ui-factory AUTHORING.md).
//    Every kind's form starts with Title (one line saying what they need); leave it out of fields.
tickets.registerType({
  key: 'db_request',              // never renamed: it is stored on every ticket
  label: 'New database',
  blurb: 'A database on one of our servers, for a project or a client.',
  prefix: 'DB',                   // tickets read DB-1042
  fields: [
    { label: 'Database name', required: true, validation: { maxLength: 60 } },
    { label: 'Expected size', type: 'dropdown', options: ['Under 10 GB', '10 to 100 GB', 'More'] },
    { label: 'What is it for', type: 'textarea', required: true }
  ],
  approval: { role: 'IT Head' },  // or { by: 'manager' } (findApprover below), or leave it out
  handledBy: { role: 'DBA' },     // a team is a role
  due: { after: 2, unit: 'days' } // minutes | hours | days, from when the team gets it
  // reminders: { … }             // the workflow's reminders, as on any step
})

tickets.configure({
  findApprover: async ({ kind, user }) => ({ userId: managerOf(user.id) }),  // for approval: { by: 'manager' }
  people: async (q, { user }) => [{ id, name, email }],                       // who "Give to…" offers
  link: (ticket) => 'https://app.example.com/tickets/' + ticket.id            // put in every email
})

// 2. Factory and workflow started as usual, with the emails passed in.
await factory.init({ knex })
registerWorkflow({ …, deliverNotice: tickets.deliverNotice() })

// 3. Each kind's form published (its table made), each kind's workflow kept.
await tickets.start()

// 4. The routes, with the catalog beside them (base-apis 3.3).
routes['/api/tickets'] = { router: tickets.router({ requireApi }), catalog: tickets.catalog }
```

**Migrations, in the same app:**
- `tickets.migrationsDir` goes in the **app's own database**, beside factory's.
- `tickets.authMigrationsDir` goes in its auth database, through `XEPLR_AUTH_MIGRATIONS`.

## What happens to a ticket

```
raised ─▶ To approve ─(approved)─▶ Open ─(Take it)─▶ Taken ⇄ Waiting on them ─(Close)─▶ Closed
              └─(rejected, with a reason)─▶ Not approved
any time before it is over: Withdrawn by the person who raised it, with a reason
```

- **Raise:** `POST /raise { kind, values }`, with `values.title` among them.
  - Title is the first field of every kind's form, so one Save checks it with the form's other rules. It is kept on the ticket and in the kind's table.
  - The values are saved through the kind's form, so every rule of the form applies. A refusal comes back as 400 with `fields`.
  - Then the ticket is written and its case started. If the case cannot start, nothing is left half-made.
- **Approval:** the kind's approver gets an approval task.
  - A reject needs a reason, and the requester is told it.
  - The person who raised a ticket never approves it.
- **The team:** the team's step is one task for the kind's role.
  - **Take it** claims that task, so nobody else in the team answers it.
  - **Give to…** moves the task to a person or another team, with a reason.
  - **Close** answers the task, and the case is done.
- **The conversation:**
  - A **reply** goes to the requester and is emailed. "Send and wait for them" marks the ticket **Waiting on them**, and their answer ends the wait.
  - A **note** is for the team only. The requester never sees it.
- **The status is kept true by the workflow itself.** A `ticket-status` step runs after the approval and after the team's step. That covers an approval answered from an email link that never touched these routes.

## Who may do what

The rules are decided on each ticket and refused by name. A ticket somebody may not see is answered 404, so ids cannot be fished for.

| Who | May |
|---|---|
| The person who raised it | see it, reply, withdraw it |
| Its team (holders of its role), and the person it was given to | see it, take it, reply, write notes, give it on, mark it waiting, close it |
| Its approver | see it, approve or reject it |
| Super Admin, CompanyAdmin | everything, in their company |

## Teams

**A team is a role of the app's own** (`DBA`, `Support`). Give that role the `tickets:work` group in the **app's** auth migration, or its people can see tickets but cannot work on them:

```sql
INSERT INTO "apisRolesMapping" (id, "roleId", "apiId", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), r.id, a.id, true, '*', now(), now()
FROM "roles" r JOIN "apis" a ON a."apiGroup" = 'tickets:work'
WHERE r.name IN ('DBA', 'Support')
  AND NOT EXISTS (SELECT 1 FROM "apisRolesMapping" m WHERE m."roleId" = r.id AND m."apiId" = a.id);
```

## Routes

The app mounts these, for example under `/api/tickets`. Each route checks its permission with `requireApi`.

| Method | Path | Permission | What |
|---|---|---|---|
| GET | `/kinds` | List ticket kinds | the kinds offered |
| GET | `/kinds/:key/form` | List ticket kinds | `{ kind, document }`: the kind's published form |
| POST | `/raise` | Raise a ticket | `{ kind, values }` (`values.title` required) → the ticket |
| GET | `/` | List tickets | `?view=mine·me·teams·approve·all` (all: admins), `status=open·closed·any`, `kind`, `q` (title or number), `limit`, `offset` → `{ view, total, counts, tickets }`. Stoppable: when the person leaves, the search stops in Postgres (`@xeplr/base-apis` `stoppable`, with a time limit in the database) |
| GET | `/people` | Work on a ticket | `?q` → `{ people, teams }` for Give to… |
| GET | `/:id` | Open a ticket | the ticket, `details` (the form's values as words), `messages`, `waitingFor`, `may` (what this person may do) |
| POST | `/:id/reply` | Answer a ticket | `{ body, wait? }` |
| POST | `/:id/approve` | Answer a ticket | `{ decision: approved·rejected, comment }` |
| POST | `/:id/withdraw` | Withdraw a ticket | `{ reason }` |
| POST | `/:id/note` | Work on a ticket | `{ body }` |
| POST | `/:id/take` | Work on a ticket | |
| POST | `/:id/give` | Work on a ticket | `{ userId, name, email }` or `{ role }`, and `reason` |
| POST | `/:id/close` | Work on a ticket | `{ body? }` |

**Groups** (`migrations-auth/tickets_0001_access.sql`, with the `Tickets` menu):
- `tickets:use` goes to every role.
- `tickets:work` goes to Super Admin, CompanyAdmin, Admin, Editor and Creator, plus the app's team roles (see [Teams](#teams)).

Refusals carry a `code`: `TITLE_REQUIRED`, `FORM_INVALID` (with `fields`), `NO_APPROVER`, `REASON_REQUIRED`, `BODY_REQUIRED`, `TICKET_TAKEN`, `NOT_YOURS`, `TICKET_NOT_FOUND`, `TICKET_KIND_UNKNOWN`.

## The emails

Every email is a workflow **notice**:
- If the mail server is down, it is retried at 5 and 15 minutes, then 1, 3, 6, 12 and 24 hours.
- While the app has no email set up, it is **held**, not lost.
- Its subject starts with the ticket's number, `[DB-1042] Waiting for your answer: …`. That is how a reply read from the mailbox will find its ticket (phase 2).

`deliverNotice({ send?, others? })`:
- `send(to, subject, html, { text })` sends one email. The default is `@xeplr/utils` `sendEmail`, using the app's email settings.
- `others(notice)` delivers the engine's own notices (a task given to someone, a reminder). Without it they are recorded as having **nobody** to go to, never as sent.

The emails go to the requester. A requester's reply also goes to the person who has the ticket.

## Not yet

- **Phase 2:** a customer portal (customers sign in, see only their own tickets and replies) and replies read from a mailbox (IMAP).
- Reopening a closed ticket.

## Test

```sh
npm test
```

The tests use a real Postgres and run everything over HTTP:
- the app's database with factory's tables, the kinds' own tables and tickets;
- the workflow's database;
- a real SMTP conversation for the emails.

They cover raising, the form's rules, who sees what (including another company), approval, take, replies and notes, waiting, close, give to a person and to a team, withdraw, and every email. One proves that a list nobody waits for stops in Postgres: the query is gone from `pg_stat_activity`.

**A real tickets server for other tests:** `require('@xeplr/tickets/testing/server.js').startTestServer()` starts all of the above, with two example kinds, and drops its databases on `stop()`. Sign-in comes from `x-test-*` headers (`as(id, roles)`), so it is for tests only. `@xeplr/ui-tickets` runs its screens against it.

`catalog.test.js` checks the catalog against the real router. It also applies `@xeplr/auth`'s migrations and then these, and checks that every route reaches a role besides Super Admin.

The Postgres comes from `PG_HOST`, `PG_PORT`, `PG_USER` and `PG_PASSWORD`, or this machine's own. Without one, the tests are skipped and say so.

## Licence

MIT
