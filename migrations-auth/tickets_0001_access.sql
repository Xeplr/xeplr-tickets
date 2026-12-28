-- tickets_0001_access.sql (@xeplr/tickets) — the Tickets page and its routes
-- (lib/router.js). Named for this package so it never collides with an app's
-- own auth migrations in the one ledger. Every insert is insert-if-absent, so
-- a re-run (or an app that has the rows) adds nothing.
--
-- The menu name is the KEY: an app's drawer entry must be EXACTLY 'Tickets'.
-- The apis names match lib/router.js's API map.
--
--   tickets:use    raise one, my tickets, open one, reply, approve, withdraw —
--                  every role: lib/tickets.js shows a ticket only to the
--                  people it is about (who raised it, its team, its approver)
--   tickets:work   take, give on, notes, close — the staff roles here. A TEAM
--                  is a role of the app's own ('DBA', 'Support'): the app's
--                  migration grants it tickets:work (README, "Teams").
-- Roles an app does not have are skipped (the JOIN finds none).

INSERT INTO "menus" (id, name, "menuGroup", "isPublic", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), 'Tickets', 'tickets:use', false, true, '*', now(), now()
WHERE NOT EXISTS (SELECT 1 FROM "menus" WHERE name = 'Tickets');

INSERT INTO "apis" (id, name, "apiGroup", "isPublic", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), name, "group", false, true, '*', now(), now()
FROM (VALUES
  ('List ticket kinds', 'tickets:use'),
  ('Raise a ticket', 'tickets:use'),
  ('List tickets', 'tickets:use'),
  ('Open a ticket', 'tickets:use'),
  ('Answer a ticket', 'tickets:use'),
  ('Withdraw a ticket', 'tickets:use'),
  ('Work on a ticket', 'tickets:work')
) AS v(name, "group")
WHERE NOT EXISTS (SELECT 1 FROM "apis" a WHERE a."apiGroup" = v."group" AND a.name = v.name);

WITH grants(role, "group") AS (VALUES
  ('Super Admin', 'tickets:use'),
  ('CompanyAdmin', 'tickets:use'),
  ('Admin', 'tickets:use'),
  ('Editor', 'tickets:use'),
  ('Creator', 'tickets:use'),
  ('Viewer', 'tickets:use'),
  ('User', 'tickets:use'),
  ('Super Admin', 'tickets:work'),
  ('CompanyAdmin', 'tickets:work'),
  ('Admin', 'tickets:work'),
  ('Editor', 'tickets:work'),
  ('Creator', 'tickets:work')
)
INSERT INTO "apisRolesMapping" (id, "roleId", "apiId", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), r.id, a.id, true, '*', now(), now()
FROM grants g
JOIN "roles" r ON r.name = g.role
JOIN "apis" a ON a."apiGroup" = g."group"
WHERE NOT EXISTS (SELECT 1 FROM "apisRolesMapping" m WHERE m."roleId" = r.id AND m."apiId" = a.id);

INSERT INTO "menuRolesMapping" (id, "menuId", "roleId", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), m.id, r.id, true, '*', now(), now()
FROM "roles" r JOIN "menus" m ON m.name = 'Tickets'
WHERE r.name IN ('Super Admin', 'CompanyAdmin', 'Admin', 'Editor', 'Creator', 'Viewer', 'User')
  AND NOT EXISTS (SELECT 1 FROM "menuRolesMapping" x WHERE x."roleId" = r.id AND x."menuId" = m.id);
