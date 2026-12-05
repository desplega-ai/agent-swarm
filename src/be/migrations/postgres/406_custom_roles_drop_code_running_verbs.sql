-- These verbs let a custom role run code (repo url and hooks on workers, extensions in the
-- API process). They are now admin only, so take them away from roles built before that.
DELETE FROM "role_permissions"
WHERE "verb" IN ('repo.exec-config.write', 'extension.write', 'extension.activate')
  AND "roleId" IN (SELECT "id" FROM "roles" WHERE NOT "isBuiltin" AND NOT "grantsAll");
