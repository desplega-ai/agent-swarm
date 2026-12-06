-- Model group writes are now admin only (Settings > Models is an admin page), so take the
-- verb away from custom roles built from the Configuration area before that.
DELETE FROM "role_permissions"
WHERE "verb" = 'models.groups.write'
  AND "roleId" IN (SELECT "id" FROM "roles" WHERE NOT "isBuiltin" AND NOT "grantsAll");
