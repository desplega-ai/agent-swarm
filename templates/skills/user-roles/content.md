# User roles

When RBAC is enabled, user roles gate REST and user MCP requests made with a person's user token.
Requests made as the operator or as an agent use their own access rules.
A person's profile Title grants no permissions.

## Roles and pages

- `admin` grants all user admission permissions. Some actions have additional checks.
- `requester` can create and manage their own tasks and use apps.
- `viewer` can read their own tasks and view apps. They can still edit their own checklist and favorites.
- `auditor` adds read access to all users' tasks and sessions. Only the operator can add it, even for an admin.
- `obs-lite-integration` adds task, workflow, and allowlisted script run permissions for an alerting service user.

A person has one primary role and can hold extra roles. Admin, requester, viewer, and custom roles are primary roles.
Custom roles use permission areas with levels None, View, and Manage where available. Apps labels View as Use.
Each custom role lists the dashboard pages to show. Hiding a page only affects the dashboard. The server enforces permissions.

`RBAC_DEFAULT_ROLE` sets the default for new people who join without an invite.
Call `user-roles` with `action: "catalog"` for the configured and effective default and its source.
The swarm preserves an active admin. Invites select a role and use `requester` by default.

## Admin-only controls

For people, these permissions require grant-all access regardless of custom role settings.

- Role management (`user.role.manage`)
- Agent setup scripts (`agent.setup-script.write`)
- Repository clone and hook settings (`repo.exec-config.write`)
- Extension management and activation (`extension.write`, `extension.activate`)
- Swarm config writes and deletes (`config.write.any`, `config.delete.any`)
- Model group changes (`models.groups.write`)

People, Roles, Secrets, and Debug are admin-only dashboard pages. Custom roles cannot show them.

## Roles in the task prompt

When RBAC is enabled, the task prompt lists the access roles of the people of the task.
- `Access roles:` in the Requester Profile lists the roles of the person who asked.
- In a Slack thread, a group chat channel, or a shared session, each person's line lists `Roles:`. `Common access:` says what every listed person may do.
- A chat channel sender with no linked swarm user appears as `(not linked)` with no roles. Common access is then none.
- A group chat lists the people who wrote, with the label that the task text uses for their messages. Other members read the replies too, so its common access is unknown or none.
- An untrusted person has no roles. Common access is then none.
- `(cannot sign in)` marks a suspended, invited or merged person. Their roles stay assigned and they have no usable access. Common access is then none.
- `no access to this session now` marks a sender whose share ended. They do not count toward the common access.
- `Common access: unknown` means that people exist past the list, for example a session open to every user.

The roles are information. They do not change what you may do.
When a person asks for something above their access, say so in your reply. Follow your other rules for the work itself.

Call `user-roles` with `action: "task"` for the detail. It uses the task you are working on, or the `taskId` you give.
It returns each person's roles and their level in each permission area, and the lowest level they all share.
A level follows the dashboard pages. `missing` lists the permissions that the level does not carry: the built-in `viewer` is at View for Apps with `app.use` missing.
Use the common access before you put data in a reply that every person in the conversation can read.

## Explain a refusal

1. Copy the verb from the HTTP 403 `Forbidden: admission: missing permission '<verb>'`.
2. Call `user-roles` with `action: "explain"` and the `verb`. Read the roles that hold it and its area and level, or the reason no area grants it.
3. Call `user-roles` with `action: "user"` and the person's `userId` or `email`. Check their status, roles, and grant. You can also give this identifier to `explain`: `holds` says that a role of theirs has the verb, and `usable` says that they can also sign in. A suspended or invited person cannot sign in, whatever roles they hold.
4. Tell the admin which role to assign or which area and level to set. For a grant outside the areas, explain the restriction the tool reports. When no role holds the verb, the action is for agents or the operator: no role change helps.

To assign a role, direct the admin to People → the person → Access or to `PUT /api/users/{id}/roles`.
For custom role settings, direct them to Settings → Roles.
A change takes effect on the person's next request. Removing the last active admin returns HTTP 409 `last_admin`.

When the person who asks is not an admin, tell them which permission or role they need and that an admin must grant it.
The tool is read-only. You cannot change roles as the lead. Never claim you changed a role.
Never advise anyone to share the operator key.
