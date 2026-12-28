// What the tickets' router serves, by group — for the app that mounts it.
//
// The app mounts `router()` and this list together (@xeplr/base-apis 3.3:
// `routes: { '/api/tickets': { router: tickets.router(cfg), catalog: tickets.catalog } }`),
// and base-apis registers each route with the app's auth, with the app's
// prefix in front. Each route carries the name it checks with requireApi as
// `label` (the rows are in migrations-auth/tickets_0001_access.sql).
//
// Every route lib/router.js serves is here, and nothing else:
// test/catalog.test.js lists the real router and fails when they differ.
//
//   tickets:use    raise, list, open, answer — everyone: a ticket is only
//                  shown to whoever it is about (lib/tickets.js)
//   tickets:work   take, give, close, notes — the teams. A team is a role of
//                  the app's own: grant it this group in the app's migration
module.exports = {
  source: '@xeplr/tickets',
  groups: ['tickets:use', 'tickets:work'],
  routes: [
    { method: 'GET',  path: '/kinds',           group: 'tickets:use',  label: 'List ticket kinds' },
    { method: 'GET',  path: '/kinds/:key/form', group: 'tickets:use',  label: 'List ticket kinds' },
    { method: 'POST', path: '/raise',           group: 'tickets:use',  label: 'Raise a ticket' },
    { method: 'GET',  path: '/',                group: 'tickets:use',  label: 'List tickets' },
    { method: 'GET',  path: '/people',          group: 'tickets:work', label: 'Work on a ticket' },
    { method: 'GET',  path: '/:id',             group: 'tickets:use',  label: 'Open a ticket' },
    { method: 'POST', path: '/:id/reply',       group: 'tickets:use',  label: 'Answer a ticket' },
    { method: 'POST', path: '/:id/note',        group: 'tickets:work', label: 'Work on a ticket' },
    { method: 'POST', path: '/:id/approve',     group: 'tickets:use',  label: 'Answer a ticket' },
    { method: 'POST', path: '/:id/take',        group: 'tickets:work', label: 'Work on a ticket' },
    { method: 'POST', path: '/:id/give',        group: 'tickets:work', label: 'Work on a ticket' },
    { method: 'POST', path: '/:id/close',       group: 'tickets:work', label: 'Work on a ticket' },
    { method: 'POST', path: '/:id/withdraw',    group: 'tickets:use',  label: 'Withdraw a ticket' }
  ],
  menus: [
    { name: 'Tickets', group: 'tickets:use' }
  ]
};
