# Extension system

Operator guide: [docs-site guides/extensions.mdx](../docs-site/content/docs/(documentation)/guides/extensions.mdx).

Extensions package assets for the swarm. Optional TypeScript hooks run inside the API server.
Each extension bundle contains a manifest and the files it references.
A bundle needs at least one asset. It can contain hooks, scripts, schedules, workflows, skills, and agent profiles.
Extensions install from the predefined catalog in `templates/extensions/`. With `EXTENSION_ALLOW_INLINE_INSTALL` on they can also install from an inline bundle.

## Built-in extensions

The API reconciles selected built-in assets on every boot through `src/be/extensions/builtin-install.ts`.
It composes the embedded sources into six packages:

| Package | Content |
|---|---|
| `swarm-core` | Assets that code and default prompts require. This package is required. |
| `swarm-dev-workflow` | Development methods, browser checks, and review skills. |
| `swarm-dreaming` | Memory maintenance scripts, the dreaming workflow, and its daily schedule. |
| `swarm-reports` | Reports, operational audits, reflection, and version checks. |
| `swarm-github` | GitHub scripts, workflows, schedules, and skills. |
| `swarm-integrations` | Integration scripts, workflows, schedules, and skills. |

`packages/extensions/src/builtin-groups.ts` owns the exact assignments. Assign each new seeded skill, script, workflow, or schedule to one extension in that file. Run `bun run check:builtin-extension-groups` after any change. Pass `--print` to inspect the assignments.
Built-in packages contain assets without hooks. Their records expose `source: "builtin"` and the `required` flag.
They use reserved names and remain outside the public install catalog.
REST, MCP, inline installs, and ordinary catalog installs cannot create or replace them.
Only the internal installer updates their bundles and active versions.
You cannot uninstall a built-in package or manually activate one of its versions.
You cannot disable `swarm-core`. You can disable the other built-in packages, and later boots preserve that choice.
Built-in skills use swarm scope and do not require a separate installation on each agent.
The optional `worker-profiles` package, its profiles, and real workers remain outside this built-in catalog.

### Selection and provisioning

Keep the five `SEED_*` flags compatible. They retain their names and defaults:

| Flag | Default | Effect |
|---|---|---|
| `SEED_SCRIPTS_ENABLED` | `true` | Select scripts for creation, adoption, and updates. |
| `SEED_SKILLS_ENABLED` | `true` | Select skills for creation, adoption, updates, and verified retirement. |
| `SEED_WORKFLOWS_ENABLED` | `true` | Select workflows for creation, adoption, and updates. |
| `SEED_SCHEDULES_ENABLED` | `true` | Select schedules for creation, adoption, and updates. |
| `SEED_AUTOMATIONS_ENABLED` | `true` | Allow new eligible workflows and schedules to start enabled. |

A false kind flag skips that kind without updating, retiring, deleting, or disabling its existing rows.
It does not remove package locks. Suppressed kinds remain pending for adoption until selected.
Missing targets from suppressed script or workflow kinds defer dependent schedules. The installer retries on later boots.
New automations require template opt-in, no required integration or parameter, and no recommendation to remain disabled.
The automation flag never changes existing enablement. Package disablement and dependency checks still apply.
All five flags require an API restart. Saved global configuration takes precedence over deployment values.

Storage provisioning remains independent. `agentFsProvisionSeeder` runs once per boot or CLI invocation, even when all four kinds are disabled.
The four old content writers no longer run. Imports retain the generic seeder framework.
`bun run seed:scripts` retains its name and runs selected built-ins plus provisioning through the same path as boot.
The CLI reports failures and exits unsuccessfully when installation or provisioning fails.

### Adoption and preserved copies

The installer classifies existing seeded assets before automatic writes. It preserves live IDs and operator settings.
Adoption requires verified legacy content, package metadata, scope, and ownership for the exact live row.
Legacy digests use their original serialization. The comparison excludes operator settings without changing live values.
Scripts require metadata evidence in addition to their source digest.
The installer adopts the old `procmem-mine` prototype only with exact source matching the known digest and independently verified v2.17.3 metadata.
It preserves all uncertain and non-matching copies. Older copies can omit `ok` and leave Dreaming without a measurement. Review the copy before restoring the package script.
Only global scripts and ownerless swarm skills qualify in their intended scope.
Another managed owner or an ambiguous identity blocks adoption.

Verified matches become managed. Changed package content, metadata edits, unverifiable legacy content or history, and unrelated same-name rows remain preserved replacements.
A replacement retains its content and enabled state. It receives no automatic package writes, even if its content later matches.
The reserved package name does not transfer to a renamed or recreated row.
Managed assets retain their content locks. Read `managedBy.operatorFields` before changing settings.

Each package commits its snapshot, ownership, assets, and progress together. A failed transaction preserves that package's prior state.
The installer continues with healthy packages and retries pending work on later boots.
The `builtin-extensions-adopted-v1` marker completes only after all package kinds finish. It never suppresses a previously filtered kind.
Legacy `seed_state` records remain available for comparison. Their presence does not make an image-only rollback safe.

### Recovery

For manual runs of built-in script and workflow schedules, sign in as a user or specify a registered agent.
The operator key alone returns 403. It cannot borrow the Lead's identity.
Only a verified automatic timer can select the Lead for a built-in that has no creator.

Inspect boot counts by package and kind. Logs identify preserved copies without exposing source, parameters, or input values.
Read `managedBy`, `replaces`, and dependency errors through the existing asset APIs.
Review a preserved copy before editing it. If its caller is uncertain, execution remains paused.
Create a disabled copy as the intended caller. Check its permissions and dependencies before enabling it.
Use `asset-fork` when you need independent content. The copy receives no package authority or automatic updates.
Do not delete ownership or progress records to force adoption. Correct the reported validation, ownership, or dependency problem before retrying.
Use the [rollback procedure](#rollback-to-the-previous-image) when database recovery is necessary.

The catalog and inline lifecycle below applies to optional packages unless it states otherwise.

## Lead activation and trust

Extensions are trusted in-process code with no host isolation. A lead that can
both install and activate a bundle has code execution with API-server-process
privileges, including its filesystem, network, and secrets. Import checks,
TypeScript checks, SDK permissions, and handler timeouts are not a sandbox.

`EXTENSION_ALLOW_LEAD_ACTIVATION` defaults to `true` to preserve autonomous lead
lifecycle control. Operators who do not accept that trust must set
`EXTENSION_ALLOW_LEAD_ACTIVATION=false` (or `0`) in the **API server deployment
environment** and restart every API replica. This restores operator/dashboard-user-only
`extension.activate` access for enable, disable, and activate-version, across REST,
MCP, and the script SDK. Runtime extensions cannot activate packages.
Any authenticated agent can install a draft, recorded under its `createdByAgentId`.
Workers can update and delete only their own extensions; enable, disable, and
activate-version remain denied to workers. Leads retain access to all bundles. This reserved key cannot be set through `swarm_config`, `set-config`,
or the dashboard; agents cannot turn the gate back on through those APIs.

The default accepts server-process execution by trusted leads as part of the
requested lifecycle feature. Restricting activation to a lead's own bundles would
not prevent execution of code that lead installed. The switch is an admission
control, not containment or revocation: already-enabled code continues to run,
including on restart, and existing code/configuration update paths remain available.
To stop existing extensions, an operator must disable them; imported modules can
retain side effects, so review the installation and restart the API as needed.

With permission auditing enabled, `permission_audit` records allow/deny decisions
for `extension.activate` with the calling agent in `principalId`. The batched
permission writer is best-effort and can be disabled via `RBAC_AUDIT_DISABLED`.
Agent lifecycle requests also write `lifecycle.enable.requested`,
`lifecycle.disable.requested`, or `lifecycle.activate-version.requested` to
`extension_runs`, with the calling `agentId` and target version, before lifecycle
side effects. These are request records, not success receipts; load failures get
separate `load-error` records. The run log retains only the newest 500 entries and
is deleted on uninstall. Neither log is tamper-proof against in-process code.

## Ownership and drafts

`extension.write` is resource-scoped: workers may create bundles, stage new
versions of their own bundles, and PATCH or DELETE their own disabled extensions.
Leads, operators, and dashboard users keep access to all bundles. Reinstalling a
name owned by another agent (or by an operator) does not transfer ownership.
`createdByAgentId` stays the original creator; every version records its writer as
`changedByAgentId`. GET and `extension-list` expose the creator. The nullable `agentId` remains only for legacy conversion. New installations leave it empty.

A new optional install has `enabled=false` and `status=disabled`. It creates no agent. Validation typechecks source without importing it,
so the hooks stay inert until a lead, operator, or dashboard user enables them.
Bundled scripts are live from install. Bundled schedules, workflows, and skills stay off until enable; see [Assets](#assets). An agent's subsequent version stays
inactive until explicitly activated. For enabled extensions, workers cannot PATCH
or change config/priority through reinstall: those changes reload live code.
They can stage code-only versions without replacing the active snapshot.

## Lifecycle

### Install from the catalog

`POST /api/extensions/install` takes only `{ template, priority?, config? }`.
`template` names a directory in `templates/extensions/`.
A body with `manifest` or `files` returns 400 `inline_install_disabled` unless inline install is on (see below).
An unknown template returns 404 `extension_template_not_found`.
`GET /api/extensions/catalog` and the `extension-catalog` MCP tool list the templates with asset counts, README, and installed state.
The dashboard catalog page is `/settings/extensions/new`.

The install route performs these checks:

1. Look up the template in the embedded catalog.
2. Authorize the creator or owner.
3. Parse the manifest with `ExtensionManifestSchema`. Reject unsafe bundle paths, missing referenced files, and unreferenced files. A skill directory may hold only `SKILL.md` and `files/**`.
4. Reject the worker runtime.
5. If hooks exist, reject relative, unapproved, and computed imports.
6. If hooks exist, typecheck them against `swarm-extension.d.ts`.
7. Preflight every asset outside any transaction. Scripts: import allowlist, typecheck, signature, and args schema. Schedules: timing. Workflows: parse with `ExtensionWorkflowFileSchema`, check the name prefix, and run `validateDefinition` against the executor registry. Skills: parse the `SKILL.md` frontmatter and check the name prefix.
8. Recheck ownership and store the bundle, immutable snapshot, supported operations, and active assets in one transaction.

Any failure writes nothing.
An asset name that already belongs to a script, schedule, workflow, or skill outside this extension fails install with 400 `extension_validation_failed`.
The skill check covers every scope, so an extension skill never shadows an agent or swarm skill.
The response adds `assets: { created, updated, skipped, deleted, detached }`.
`assets` is `null` when the installed version is staged, not active.

An MCP install uses the same REST route.
A new install stores a disabled draft. Agent updates store inactive versions of existing bundles.
A lead, operator, or dashboard user can enable the draft with `extension-enable`.
The MCP and script SDK surfaces also expose `extension-disable`, `extension-activate-version`, and `extension-delete`.
Deletion requires disabling the extension first; workers may delete their own disabled bundles.

### Manifest format

A template directory holds exactly one `manifest.yaml`, `manifest.yml`, or `manifest.json`.
`packages/extensions/src/manifest-format.ts` parses YAML with `Bun.YAML.parse`.
The directory name must equal the manifest `name`.
Every file the manifest references must exist.
The generator embeds the directory's `README.md`.

`templates/extensions/manifest.schema.json` is the JSON Schema for editors.
A YAML manifest references it with `# yaml-language-server: $schema=../manifest.schema.json`.
A JSON manifest references it with `"$schema": "../manifest.schema.json"`.

The manifest can declare five asset lists besides `hooks`:

- `assets.scripts[]`: `name`, `file`, `description`, and optional `intent` (defaults to `description`).
- `assets.schedules[]`: `name`, one target (`script`, `workflow`, or `task`), one timing mode, optional setup requirements, and target settings.
- `assets.workflows[]`: `file`, the bundle path of a YAML or JSON workflow file.
- `assets.skills[]`: `dir`, a bundle directory that holds `SKILL.md` and optional `files/**`.
- `assets.agentProfiles[]`: `name` and `dir`, the directory containing the template config and declared files.

A workflow file matches `ExtensionWorkflowFileSchema`: optional `$schema`, `name`, optional `description`, `definition`, and optional `triggers`, `cooldown`, `input`, and `triggerSchema`.
The name comes from the file, not the manifest.
A skill's name comes from the `SKILL.md` frontmatter.
Each file under `<dir>/files/` becomes a skill file, with its path relative to `files/`.

Optional `toolSources` picks which tool calls reach the extension's `pre.tool.call` and `post.tool.call` handlers: `"mcp"` (swarm MCP tools) and `"native"` (harness built-ins). It defaults to `["mcp"]`, so an existing tool gate never receives a `bash` call it was not written for.

`ExtensionManifestSchema` adds refinements on top of the shape:

- Every script and schedule name starts with `<extension name>-`.
- A schedule's `script` must be declared in `assets.scripts`.
- A schedule sets exactly one of `cronExpression` or `intervalMs`.
- Names do not repeat within a kind.

The workflow `name` and the `SKILL.md` frontmatter `name` must also start with `<extension name>-`.
Those names live in the asset files, so the manifest schema cannot check them.
The catalog generator (`src/extensions/catalog-build.ts`) and install preflight check them instead.
The JSON Schema does not contain any of these rules.
The catalog generator and install enforce them.

### Add a predefined extension

1. Create `templates/extensions/<name>/` with one manifest, any declared hooks, script, workflow and skill files, and a `README.md`.
2. Add the `$schema` reference to the manifest.
3. Start every script, schedule, workflow, and skill name with `<name>-`.
4. Run `bun scripts/extensions/install-template.ts <name> --validate-only` to check the working-tree template.
5. Run `bun run build:extension-catalog` and commit `src/extensions/catalog.generated.json`.
6. Add a row to `templates/extensions/README.md`.
7. Rebuild the API. The binary embeds the catalog and never reads `templates/` at runtime.

`templates/extensions/task-digest/` is the reference bundle with assets.
It ships the `task-digest-collect` script and the `task-digest-daily` schedule (cron `0 9 * * *`, UTC).
It also ships the `task-digest-report` workflow (`workflows/report.yaml`) and the `task-digest-guide` skill (`skills/task-digest-guide/`).
The workflow has one `swarm-script` node that calls `task-digest-collect` and no triggers, so you trigger it by hand.
The skill bundles `files/example-output.json`.

### Generated files

| File | Source | Build | CI check |
|---|---|---|---|
| `src/extensions/catalog.generated.json` | `templates/extensions/*/` | `bun run build:extension-catalog` | `bun run check:extension-catalog` |
| `templates/extensions/manifest.schema.json` | `ExtensionManifestSchema` in `packages/extensions/src/schemas.ts` | `bun run build:extension-schema` | `bun run check:extension-schema` |

The Lint and Type Check job runs both checks.
Never hand-edit either file.

### Assets

`src/be/extensions/assets.ts` owns asset writes.
Migration `159_extension_assets.sql` adds the `extension_assets` provenance table: one row per asset the extension created.
`seededHash` covers package content. Operator settings and runtime counters stay outside that hash.
`packages/extensions/src/operator-fields.ts` defines the package fields and operator fields.
A tracking row has state `managed` or `replaced`.
Only a managed row with matching content and the original ID can receive automatic writes.
A replacement reserves the package name and records the original ID.
Renaming, deleting or recreating a copy never transfers that reservation to another ID.
An unrelated name collision without a tracking record still rejects installation.
`enabledBefore` holds the schedule, workflow, or skill state to restore at the next enable.

Each adapter in `assets.ts` hashes the package fields for one kind.

| Kind | Hash covers |
|---|---|
| Script | Source, description, intent, signature, args schema, and `fsMode` |
| Schedule | Name, description, target, task text, task type, tags, args, required parameters, and integrations |
| Workflow | Name, definition, trigger schema, required parameters, and integrations |
| Skill | Every field an update can change except the enabled flag, plus every bundled file |
| Agent profile | Normalized defaults, description, instructions, bundled files, and setup text |

Scripts are global. Creator and editor fields identify real actors.
Scripts have no enabled state.
They are live and callable from install, and `script-run` does not check extension state.
A managed schedule can target a script, a workflow, or a task.
The server verifies the active installation before dispatch. A real worker handles each task.

Optional package workflows start with `enabled: false` (`createWorkflow` takes an optional `enabled`) and retain the real creator.
A disabled workflow ignores its triggers, and a manual trigger returns 400 `Workflow is disabled`.
A disabled workflow does not pause an enabled timer. The scheduler counts each due occurrence as an error and retries with backoff.
The fifth consecutive error disables the timer, about 51 minutes after the first due time. A restart or a workflow enable does not enable it again.
Boot pauses a built-in timer only when its workflow is missing or cannot run. To recover, enable the workflow first, then the timer.
A `swarm-script` node can call the extension's own scripts, because reconcile writes scripts first in the same transaction.

Optional package skills start with `scope: "global"`, `type: "personal"`, `ownerAgentId: null`, `systemDefault: false`, and `isEnabled: false`.
Bundled files are written with `upsertSkillFiles`.
The scope is global, not swarm, on purpose.
A swarm-scope skill resolves for every agent.
A global skill resolves for an agent only when it is installed on that agent (`agent_skills`) and enabled (`getAgentSkills` in `src/be/db.ts`).
So enabling an extension never changes which skills an agent sees.
Extensions do not install their skills on agents.
The operator enables the extension, then installs the skill on each agent with the existing skill tools (`skill-install`).
`skill-install` refuses a disabled skill, so enable the extension first.

| Action | Scripts | Schedules, workflows, and skills |
|---|---|---|
| Install (active version) | Created and callable at once | Created disabled |
| Install (staged version) | No change until activation | No change until activation |
| Enable | No change | First enable turns them on. Later enables restore the state recorded at disable, so an asset a user turned off stays off. |
| Disable | No change; still callable | Turned off. The live state is recorded first. |
| Upgrade | Pristine scripts update. Edited ones stay and report as `skipped`. | Same rule. A new asset turns on at the next enable. |
| Upgrade, asset dropped from the manifest | Deleted if pristine, detached if edited | Same rule |
| Uninstall (disabled only) | Deleted if pristine, detached if edited | Same rule |

An upgrade is `activate-version` or an install that activates the new version.
A content edit from an earlier release changes ownership to `replaced` before any automatic update or toggle.
A replacement keeps its content and enabled state through upgrades, disable, enable and uninstall.
Dropping its package name or uninstalling its extension removes only the tracking record.
If a replacement has no verified creator, the server records the original asset ID.
Schedules and workflows with that ID pause for caller review even after the tracking record disappears.
A manual run of such a schedule returns HTTP 403 with the reason and the fork steps. It starts no run.
Saving the same asset does not grant it a new caller. Review its content and dependencies.
Create a separate, disabled copy as the intended caller. Check that caller's permissions before enabling the copy.
Workflow updates merge input defaults with live input. Live values take precedence.
An input-only update adds missing defaults. An unchanged effective result causes no asset write.
Schedule updates preserve the operator's next run, worker selection and model selection.
Script updates preserve the existing executor when the package declares no executor.

### Operator fields

Read `managedBy` on a script, schedule, workflow, skill or reusable profile.
The object contains `extensionId`, `extensionName` and `operatorFields`. Independent assets return `null`.
Older APIs can omit this field. Do not infer ownership from a name.
Use `GET /api/extensions/{id}` and its `assets` array to locate live assets by kind and ID.
Script entries also include their scope. The manifest can describe a staged version with different assets.

| Kind | Editable settings |
|---|---|
| Script | `key` |
| Schedule | `enabled`, `cronExpression`, `intervalMs`, `timezone`, `params`, `nextRunAt`, `priority`, `targetAgentId`, `model`, `modelTier`, `profile`, `modelGroup`, `key` |
| Workflow | `enabled`, `params`, `input`, `cooldown`, `triggers`, `description`, `dir`, `vcsRepo`, `key` |
| Skill | `isEnabled` |
| Agent profile | None |

### Write protection

The API checks authorization first. It checks the current owner and the requested changes in the write transaction.
You can submit a complete form with unchanged package fields. A changed package field rejects the entire save, including any settings.
If an upgrade changed those fields while the form was open, refresh the asset before saving.
The lock also applies to deletes, workflow node patches, skill files and remote sync.
A disabled extension retains ownership. Enable the parent and repair missing dependencies before enabling a managed automation.

HTTP returns 403 with `code: "managed_by_extension"`, `extensionId`, `extensionName` and an error message.
MCP returns the same owner, `reason: "managed_by_extension"` and `forkTool: "asset-fork"`.
A file import reports a conflict on first adoption and on replay, even with `onConflict: overwrite`.
Import checks use the live ID and script scope. A private script can share a global script's name.

For independent profiles, send the current `revision` with PATCH or DELETE on `/api/agent-profiles/{id}`.
Use `agent-profile-update` or `agent-profile-delete` through MCP. Both operations require `agent_profile.write`.
PATCH merges supplied defaults and files, then validates the complete profile. A stale revision returns 409.
A changed profile gets a new revision. Unchanged values retain the current revision.
Editing or deleting a profile leaves existing workers and their instructions intact.

### Create an independent copy

Use the asset ID from the detail response. Send `POST /api/assets/{kind}/{id}/fork` with a new name.
For example, to copy a schedule, send this body to `POST /api/assets/schedule/{id}/fork`.

```json
{ "name": "weekday-report" }
```

The MCP tool `asset-fork` accepts `kind`, `id` and `name`. Use `script`, `schedule`, `workflow`, `skill` or `agent-profile`.
HTTP 201 returns the new `kind`, `id`, `name` and `dependencies`. A name conflict returns 409. Choose a different name.
The operation never updates an existing destination.
A shared skill needs a free name in its scope, even when another Lead owns the existing skill.
To copy a schedule or workflow, use an active user account or a registered agent. An operator key alone cannot identify the creator.

The caller needs read access to the source and permission to create the destination.
The Lead needs `script.global.write` for a global script or `skill.create.swarm` for a shared skill.
A private script stays with its agent. Profile copies require both `agent_profile.read` and `agent_profile.write`.

- A script keeps its code, executor and argument schema.
- A skill keeps its files. The copy uses the new name and has no remote source or system lock.
- A worker profile starts at revision 1. Its setup script stays inert. Creating a worker still requires separate permission and explicit setup approval.
- A schedule or workflow starts disabled. It has no execution history. A schedule has no next run until you enable it.

A copy receives no package updates or extension permissions. Copying an automation does not copy its dependencies.
Check each package reference in `dependencies` before enabling the copy.
Only the creator can edit a copy, move its namespace, or start, retry or cancel a run.
While the creator remains active, only that creator can disable or delete the copy.
If the creator becomes inactive or no longer exists, a manager with write access to all such assets can disable or delete the copy.
The manager cannot change its content or run it.
Workflow copies reject webhook and event triggers.
If you create the copy as a user, choose a child workflow that you also copied under that account.
If you need to change another user's automation, create your own copy.
A copied schedule runs its explicit target. It does not activate workflows through implicit schedule triggers.
Use an independent workflow for a workflow target. A managed workflow runs under its installation, which the copy cannot inherit.
A script target runs with the verified caller's permissions. If the caller is unknown, execution must stay paused.

If a package removes a target, the affected copy stays in the swarm.
Read `dependencyError` on the schedule or workflow. Select an available replacement and save the copy before enabling it.
A different asset with the same name does not repair the reference.
To recover a preserved automation with an uncertain caller, create a new copy as the intended caller and review its dependencies.

### Review preserved copies

Use `GET /api/extensions/replaced-assets` or `extension-replaced-assets` to list live replacements.
Each entry identifies the installation, active version, original asset ID, asset kind, name and changed fields.
The response gives field names only. Keep the opaque `reviewRevision` with that entry.
An empty `differingFields` list means that each compared field equals the extension version. It does not prove a user edit.
For example, a missing seed record makes an unchanged asset a replacement.

To review a replacement in the dashboard, open **Settings**, then **Extensions**, and select **Details** on the extension.
The section **Replaced by your copy** links to each replaced asset and names its changed fields.
The asset name is a link only for a person with access to that asset page. The review request uses this path, so it contains no asset ID.

When a Lead is available, the server assigns a system task of type `extension-replaced-review`.
If no Lead has registered, the server checks again at registration and on the next boot.
The Lead uses `request-human-input` to send admins one request with a separate choice for each revision.
Keep source, prompts, credentials and field values out of the request.

- **Keep my copy** leaves the local asset independent. An unanswered question also leaves the asset unchanged.
- **Restore the extension version** permits the Lead to restore only the identified revision.
  The server verifies the admin's answer against the system task, installation, active version and original asset.

For a direct restore, an admin or operator sends `POST /api/extensions/{id}/assets/{kind}/{assetId}/restore`.
Use the installation ID for `id`. Send `{"reviewRevision":"<revision from the list>"}`.
For a delegated restore, the Lead must also send the matching `approvalRequestId`.
The MCP tool `extension-restore-asset` takes these fields plus `extensionId`, `kind` and `assetId`.
An ordinary task or a free-text approval grants no permission.

If a follow-up task ends early, the server checks for unfinished restores at the next boot or Lead registration.
The Lead can resume each unchanged revision with its original approval. The server skips completed restores and decisions to keep a copy.
If a Lead completes a review without progress, the server stops automatic retries for its approved restores.
The same limit applies after three interruptions without progress.
The original approval remains valid for the unchanged revision. The Lead can retry manually after you correct the cause.
Unanswered revisions remain eligible for review.

The server saves the current content in an independent recovery copy before it restores the original ID.
It can reuse an unchanged recovery copy for that revision. Recovery skills, workflows and schedules start disabled.
The original asset retains its operator settings and enabled state. The extension manages its content again.
If the extension is disabled, the server saves the original enabled state and pauses the asset until you enable the extension.
Scripts have no enable switch. You can call the recovery script by its new name.
Save the returned `recoveryCopyId`. Repeating a completed restore creates no additional copy.

HTTP 403 means the caller lacks authorization or a matching decision.
On HTTP 409, fetch the list again and review the current revision. Never transfer an earlier choice to a new revision.
If recovery fails, the transaction leaves the local asset intact.

#### Edit a recovery copy

The restorer creates the recovery copy. Recovery copies follow the ordinary rules for copies.

| Restore | Creator of a new recovery copy |
| --- | --- |
| An admin selects **Restore** in the dashboard | That admin |
| The Lead restores after an admin answers **Restore** | The Lead agent |
| The operator key restores | None |

A restore can reuse an unchanged copy of the same revision, for example a fork that someone made before the restore.
That copy keeps its creator and its name.
A new copy is named `<name>-recovery-<8 characters>`. The 8 characters follow `rr1_` in the review ID.
If that name is taken, the server adds `-2`, `-3` and so on.
The review request shows the first name.
For a workflow copy that the Lead created, **Workflow details** on the workflow page names the Lead.
If the server refuses to enable or disable a copy, the dashboard shows the reason.
For a missing setup value or integration, the dashboard names what to set or connect.

The creator controls schedule and workflow copies only:

- Only the creator can edit, enable or run a schedule or workflow copy that the Lead or a person created. Other callers get HTTP 403.
- A schedule or workflow copy from the operator key has no creator. A person can edit and enable it, but each run pauses for caller review.
  A manual workflow run waits with `Execution paused for caller review`. A manual schedule run returns HTTP 403 with the same reason and the fork steps, and starts no run.
- To use a schedule or workflow copy that you cannot change or run, fork it. The fork keeps the content, starts disabled and has you as its creator.
  In the dashboard, open the copy with your own token and select **Fork**. The bare operator key cannot fork a schedule or workflow.
  With the API, send `POST /api/assets/{kind}/{id}/fork` with a new `name`, with a user token or as the Lead.
- The Lead can also change its own copy when an admin asks for it.
- An admin can edit a skill copy directly. A Lead changes a script copy, as for any global script.

A fork starts disabled and receives no package updates.
To enable a fork, set its setup values and connect its integrations first.

### Upgrade existing installations

Before built-in installation, imports, extension loading, or requests, the API converts legacy hashes in one transaction.
The conversion reads the immutable active snapshot, including when a newer inactive draft exists.
It verifies the legacy digest and compares package fields with identical normalization.
A previous release could skip a package update after a cron or input edit.
For a name in the active manifest, an earlier immutable version can prove the exact stored baseline.
The next upgrade then updates the package fields and keeps operator settings.
The server pauses an older target that differs from the active declaration.
Review the active version. Send `POST /api/extensions/{id}/activate-version` with its numeric `version` to apply the missed update.
When an asset fails preflight, the server preserves it as a replacement. Other assets retain their own verified baselines.
Install a corrected version before activation. Keep a replacement independent until you review the local copy.
The API leaves tracking and links unchanged when legacy identity evidence is inconsistent.
Review the original identity or validation error and restart after correcting the evidence. The next boot retries that installation.
An installation that was never enabled has no link. Its tracked assets identify the legacy agent.
Until conversion, cleanup keeps that agent. The API refuses enable, uninstall, version activation and new versions for that installation.
When tracked assets name more than one exact identity, correct the asset creators and restart. An exact identity that no tracked asset names is an orphan.
Only proven matches remain managed. Edited content and uncertain baselines become replacements.
New bundle digests use deterministic nested key order. Historical digests require verifiable legacy serialization or exact trusted catalog evidence.
An invalid digest or mismatched permission pins prevent loading and persist an error status.
Version history remains readable with no supported operations for unverifiable versions.
PostgreSQL may have reordered keys in an older inline manifest. If the original digest cannot be verified, submit the reviewed bundle again.
The API stores a new version. Review its operations before activation. Existing independent copies remain intact.
Historical task and steering origins retain the installation ID. Version zero explicitly means the historical version is unknown.
Conversion preserves default subscription creation evidence before built-in installation.
Cleanup retries require identical original links and current trusted seed hashes. Initial uncertainty remains blocked after a seed update.
The transaction also records legacy identity evidence and writes `extension-asset-hash-v2=complete` in maintenance state.
A conversion failure aborts startup and preserves the prior database state.
Committed diagnostics identify preserved copies by installation ID, extension name, kind, original asset ID, declared asset name and reason.
Installation-level review diagnostics log the installation ID, extension name and reason (plus `stateConflicts` on state conflicts).
Diagnostics scrub secrets, escape names to one line, and exclude content or operator values:

- `package_content_changed`: live package fields differ from the verified package baseline. The local copy stays independent.
- `unverified_baseline`: the active snapshot digest, preflight plan, or legacy hash cannot prove the original baseline. Review the asset before replacing or reinstalling.
- `identity_or_scope_changed`: the original asset ID was renamed, changed scope or ownership, or was deleted while another row took its name. The extension keeps a name reservation without claiming the other row.
- `imported_entity`: a file import owns the asset ID, so the extension preserves it as replaced.
- `legacy_preflight_requires_review`: one or more assets in the active legacy snapshot failed validation. Valid assets keep their baselines. Invalid assets become preserved replacements (`unverified_baseline`). Install a corrected version before activation.
- `legacy_identity_requires_review`: the legacy extension agent failed provenance checks, so that installation stays unconverted until repaired and restarted.
- `legacy_state_conflict`: one or more legacy KV keys already existed in `extension:<installation-id>`. Both namespaces keep their values for review.

Cleanup follows the commit and retries blocked retirements on every boot.
Each deferred cleanup warning names the reason, any live reference blockers, the legacy `agentId`, and the `extensionName`.
An old image can recreate a legacy link or orphan. The next candidate boot verifies that evidence again.
State moves from `task:agent:<old-id>` to `extension:<installation-id>` with its expiry and timestamps.
A conflicting key remains in both namespaces for review.
Historical actor IDs and verified permission pins remain unchanged.
Writes run in dependency order: scripts, workflows, schedules, skills, and agent profiles.
Removal runs in reverse: agent profiles, skills, schedules, workflows, and scripts.
`DELETE /api/extensions/{id}` returns `{ deleted: true, assets: { deleted, detached } }`.

### Compare an isolated upgrade

Use a disposable database. Obtain approval before you copy production data.
Block outbound traffic before either image starts. Stop workers and disable scheduling, heartbeat, script supervision, callbacks and integrations.
Check the stored configuration for overrides. Verify that no tasks or runs start during the rehearsal.

Run the inventory command in the same network namespace as the isolated API.
Use a numeric loopback address, unset proxy variables and supply the local key through `SWARM_API_KEY`.
Use one private digest key for every capture in this rehearsal.

```sh
umask 077
scratch=$(mktemp -d)
export ASSET_INVENTORY_KEY_FILE="$scratch/key"
openssl rand 32 > "$ASSET_INVENTORY_KEY_FILE"
inventory() {
  bun --no-env-file scripts/extensions/asset-inventory.ts "$@"
}
inventory --api "$API" --label A --out "$scratch/A.json"
# Stop the previous image. Start the candidate on the same isolated database.
inventory --api "$API" --label B --out "$scratch/B.json"
inventory --before "$scratch/A.json" --after "$scratch/B.json" --report "$scratch/A-B.json"
```

Exit 1 requires review. Inspect each change against the catalog and the original rows.
For an expected difference, copy its fields into a JSON array and add a `reason` to that object.
Pin the ID or scoped identity. A field change needs `field`, `before` and `after`. A duplicate identity needs `side`.
Additions need the full `after` record. Removals need the full `before` record.
Never generate approvals from the observed differences alone.

```sh
inventory --before "$scratch/A.json" --after "$scratch/B.json" \
  --expect "$scratch/reviewed.json" --report "$scratch/verified.json"
```

The comparison rejects unexplained differences, unused required rules and truncated lists.
Exit 2 indicates invalid inputs. Exit 3 indicates a failed capture. Choose new filenames for each run.
Repeat the capture after restart. Compare it with B without any exceptions.
Inspect the coverage limits. Check masked settings, migrations, maintenance markers and version history separately.

Both images retain 500 runs per extension. The API cannot prove that a page of 500 contains every run.
Keep writes frozen. Export the full ID map from the same isolated database before each capture.
Use a new private file each time. Pass its path to `--extension-run-ids` during capture.
The command rejects a missing, extra or reassigned run. Without the map, a full page blocks comparison.

```sh
psql "$ISOLATED_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 \
  -c 'SELECT coalesce(json_object_agg(id, "extensionId"), json_build_object()::json) FROM extension_runs' \
  > "$scratch/A-runs.json"
inventory --api "$API" --extension-run-ids "$scratch/A-runs.json" --label A --out "$scratch/A-verified.json"
```

The API omits pinned workflow callers and hidden extension identities. Run these reads locally on the frozen copy.
Compare active run IDs, caller fields and owners before dispatch. Treat unexpected changes or a missing caller as a release blocker.
Keep the results private. The last two queries require the migrated schema.

```sql
SELECT id, "workflowId", status, principal FROM workflow_runs
WHERE status IN ('running', 'waiting') ORDER BY id;
SELECT id, name, status FROM agents WHERE name LIKE 'ext:%' ORDER BY id;
SELECT id, "extensionId", "extensionName", "convertedAt" FROM extension_identity_retirements ORDER BY id;
SELECT agent_id, count(*) FROM agent_history
WHERE event = 'deleted' AND actor_ref = 'system:extension-migration' GROUP BY agent_id;
```

Keep reports private. They contain names and paths. Delete the key, captures, reports and scratch database after review.

### Release scope

`apps/ui/src/lib/managed-assets.ts` sets `MANAGED_ASSETS_MIN_VERSION` and `BUILTIN_EXTENSIONS_MIN_VERSION` to 2.19.7.
Release 2.19.6 shipped without either layer.
These dashboard gates assume that release 2.19.7 ships managed assets and built-in extensions together.
If a separate release ships first, raise the gate of each layer that it does not contain. Do this before that layer ships.
Each gate must equal the first version that contains its layer.

### Rollback to the previous image

An image-only rollback is unsafe on a converted database. Retained seed hashes do not restore the old identities or execution policy.
The previous scheduler can interpret a missing creator as the operator. Disabling an extension does not protect independent copies.
The previous image also recreates legacy identities and returns HTTP 500 for built-in extension details on a converted database.
Synthetic rehearsals used v2.19.4 on PostgreSQL and v2.19.5 on SQLite and PostgreSQL as the previous release.
Both confirmed the HTTP 500 responses, the recreated identities, and an exact restoration of the verified backup. Neither tested the scheduler risk.

1. Stop all workers, the scheduler, dispatch, inbound webhooks, and integrations. Then freeze writes and take the pre-upgrade backup.
2. Verify restoration on a separate database. Keep writes frozen until you accept the upgrade or complete recovery.
   A failed built-in installation does not stop startup. Accept the upgrade only after these three checks pass:
   - `GET /api/stats` reports `builtinExtensions.degraded: false`. Only a failure or deferral in `swarm-core`, or a failed marker write, sets it.
   - `SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = 'builtin-extensions-adopted-v1'` returns `complete`. A false kind flag keeps it pending.
   - The boot log has no `[builtin:<package>] FAILED` line and no `[builtin:<package>:<kind>]` count with `failed` above 0.
     A failed optional package does not set `degraded`. To find one, search the boot log with `grep -E '\[builtin:[^]]+\] (FAILED|.*failed=[1-9])'`. Expect no output.
3. Before rollback, freeze writes, stop dispatch, and stop the candidate and all workers.
4. Restore the verified pre-upgrade database and its matching configuration. Use the previous image.
5. Start that image with dispatch isolated. Check installation links, caller identities, worker settings, schedules, dependencies, and recent history.
6. Enable old dispatch only after the restored state passes those checks.

If writes resumed, preserve the current database and reconcile intervening changes before restoration.
See [PostgreSQL backups](./postgres.md#backups) for backup requirements, including the encryption key.

### Inline install

`EXTENSION_ALLOW_INLINE_INSTALL` (default `false`, Security group in the dashboard, read per request) lets `POST /api/extensions/install` take `{ manifest, files, priority?, config? }` instead of `{ template }`.
The two forms are mutually exclusive; `manifest` and `files` must both be present.
The `extension-install` MCP tool exposes the same fields.

- The flag is checked first, while the body is parsed, so a disabled install answers 400 `inline_install_disabled` before any manifest validation.
- With the flag on, the `extension.install.inline` verb (legacy rule `lead-or-operator-or-user`) gates the call. A worker gets 403. `extension.write` still applies on top, with the same owner rules as a catalog install.
- After that the path is the catalog path: `validateBundle`, then `installExtensionWithAssets`. The manifest and files come from the request instead of `catalog.generated.json`. A new extension lands disabled; a lead reinstall never activates; an operator or dashboard user can activate an enabled package on reinstall if permissions do not expand.
- The key is a normal `swarm_config` key, so a lead can set it. Setting `EXTENSION_ALLOW_LEAD_ACTIVATION=false` keeps enable operator-only.

### Extensions installed inline

Extensions installed from inline bundles before the catalog keep loading, enabling, disabling, and uninstalling.
They have no asset rows.
They can receive new inline versions while inline install is on.
Installing a catalog template with the same name appends a version to the existing extension.

### Load and reload

Install creates an installation identity. Enable validates its active snapshot.
The dispatcher registers handlers only when the active manifest declares hooks.
The loader writes the active snapshot to a process-specific temporary directory.
It creates runtime shims and imports the TypeScript module in process.
It validates `configJson` against the optional exported Zod schema.
It then registers the module's handlers.
Enable turns the schedules, workflows, and skills on only after the hooks load, so a load error leaves them off.

Enable and disable update the local registry immediately.
An operator reinstall applies settings and code together when the new version needs no additional permissions.
An update that needs additional permissions stays inactive. Submit code separately and use PATCH for live settings.
A failed import or invalid configuration leaves the selected version, draft, permissions and settings unchanged.
An authorized lead/operator/dashboard-user PATCH reloads an enabled extension immediately.
Version activation reloads the extension when it is enabled.
A 30-second poll detects database changes from another API process.
This poll does not provide coordinated multi-replica execution.

Disable turns off the schedules, workflows, and skills, removes all registered handlers, and revokes installation credentials.
Uninstall requires a disabled extension. It deletes its stored history, deletes pristine assets, and detaches edited ones.

```mermaid
flowchart TD
    A[Install catalog template] --> B[Validate manifest paths imports types and assets]
    B --> C[Store installation snapshot and assets]
    C --> D{Lead or operator enables it?}
    D -- No --> E[Keep hooks and assets off]
    D -- Yes --> G[Load active snapshot]
    G --> H[Register declared hooks]
    H --> F[Turn schedules workflows and skills on]
    I[Boundary entry point] --> J{isInTransaction}
    J -- Yes --> K[Log violation and continue]
    J -- No --> L[Dispatch pre handlers]
    L --> M{Result}
    M -- Continue --> N[Run core operation]
    M -- Modify --> O[Validate change]
    O --> N
    M -- Block --> Y[Blocked attempt event]
    Y --> P[Return blocked result]
    Y --> X[Dispatch post handlers]
    N --> Q[Task event after commit]
    N --> R[Tool event after finalization]
    V[Authorized Slack message] --> W[Post Slack message]
    W --> I
    Q --> X[Dispatch post handlers]
    R --> X
    L --> S{Handler failure}
    X --> S
    S -- Fewer than five --> T[Record failure and continue]
    S -- Five consecutive --> U[Auto-disable extension]
```

## Dispatch contract

With OpenTelemetry enabled, a dispatch with at least one matching handler emits an
`extension.dispatch <event>` span under its active parent (for example
`mcp.tool <name>` for MCP tool hooks). It covers the whole chain: handlers, result
validation, and run-log writes. Attributes are `extension.event`,
`extension.handlers` (matching handlers), and, for pre events, `extension.outcome`
(`ok`, `modified`, or `blocked`) plus `extension.blocked_by` (extension id); post
events set `extension.failed_handlers`. Dispatch fails open, so this span keeps OK
status. A dispatch with no matching handler emits no span.

Each handler emits a child `extension <event>` span with `extension.id`,
`extension.name`, `extension.event`, and `extension.outcome` (`ok`, `blocked`,
`error`, or `timeout`). Throws and timeouts record the exception and set error
status.

`src/extensions/contract.ts` defines every event payload and modification shape.
`src/extensions/dispatcher.ts` owns ordering, handler limits, result handling, and run records.
Each run record stores the event, action, duration, message, the acting agent id when the event carries one, and a short secret-scrubbed subject (tool name, task origin and description snippet, Slack channel, or task id). Full payloads are never stored.
Boundary code calls `dispatchPre` or `dispatchPost`.
Boundary code never reads the registry.

Call `dispatchPre` only at an entry point before a transaction starts. When the task must be created inside a transaction (schedule firing, deferred waits), call `prepareTaskWithSiblingAwareness` outside it and pass the result in.
`requestSteering` dispatches `pre.task.steer` before resuming a paused task or writing steering rows and logs. Only nonempty message text can be modified. A block throws `SteeringBlockedError` (HTTP 403 / MCP tool error); Slack and Chat SDK consume it without falling back to task creation. Slack acknowledgement log rows are written only after an allowed steer.
The dispatcher calls `isInTransaction()` as a defensive guard.
If the guard detects a transaction, the dispatcher logs the event and returns `continue`.

Handlers run in ascending priority order.
The extension name resolves equal priorities.
Each valid modification becomes the next handler's input.
The first block result stops the chain.
Each boundary validates a modification against a schema before it applies the change (`validateModify`). An invalid modification is recorded as an extension error and ignored, and the core operation continues.

Events for existing tasks run after commit.
The post bridge reads the current task and then calls `dispatchPost`.
Blocked task creation emits `task.create_blocked` once per attempt, without a task row.
The bridge forwards it as `post.task.blocked` and skips the creating extension.
Tool post events run after tool result finalization.
The Slack post event runs after authorization and before route dispatch.
`pre.chat.route` runs after the Chat SDK thread buffer flushes and before task creation, outside any transaction. `post.chat.message` is bridged from the `chat.message.received` and `chat.message.sent` bus events.

## Failure handling

The default handler limit is 5 seconds.
`EXTENSION_HANDLER_TIMEOUT_MS` can change that limit.
A throw, timeout, invalid result, or invalid modification fails open.
The dispatcher records an `error` or `timeout` run and continues the core operation.

Each failure increments the extension's consecutive failure count.
Any successful handler resets the count.
`EXTENSION_MAX_CONSECUTIVE_FAILURES` controls the limit and defaults to 5.
The final failure sets `status` to `auto-disabled`, unregisters the extension, and pauses its schedules, workflows, and skills through `setAssetsEnabled(id, false)`.
A lead or operator must enable the extension again, which restores them.

The run log keeps the newest 500 records per extension.
The boot path and reload poll prune older records.
All emitted error text passes through `scrubSecrets`.

## Handler context and identity

`buildCtx` provides six fields:

- `swarm` provides the script SDK through loopback HTTP.
- `state` uses namespace `extension:<id>` and prefixes keys with `ext:<name>:`.
- `config` contains validated operator configuration.
- `log` emits scrubbed messages.
- `signal` aborts when the handler reaches its time limit. Registration removal surfaces as a thrown `ExtensionAbortedError` on the next `ctx` call.
- `event` identifies the event, extension version, and dispatch time.

The extension identity contains the installation ID and active version.
The bridge validates a temporary installation credential before assigning `callOrigin: "extension"`.
An agent header grants no extension authority.

The server records the originating installation and version when an extension creates a task.
Task events skip the originating installation, including after a restart.

A handler that calls an external API reads its credential from `process.env`, not from `ctx.swarm.config_get`.
The extension policy denies `config_get`. A plain `fetch` has no egress substitution.
The API process loads global `swarm_config` rows into `process.env` at boot and on config reload.
Read it under a fixed variable name, and take the target host from a fixed variable too.
Do not put the variable name or the host in extension config: config is lead-writable, so either field lets a lead make the API process read any env secret and send it to any host.
Refuse a non-https host (see `templates/extensions/deploy-awareness`).

## Configuration and read safety

The database stores the raw `configJson` value.
REST and MCP read paths call `scrubSecrets` before they return it.
PATCH accepts previously returned `[REDACTED:name]` placeholders at any depth (objects and arrays).
The route restores each matching stored value before it validates the configuration.

Handlers never receive a database client.
They use `ctx.state` and `ctx.swarm` for state and swarm operations.

## Add an event

1. Add the event and types to `src/extensions/contract.ts`.
2. Run `bun run build:extension-types`.
3. Add one `dispatchPre` or `dispatchPost` call at the entry point.
4. Keep a pre-event call outside every database transaction.
5. Revalidate each pre-event modification at the boundary.
6. Add a fixture under `src/tests/fixtures/extensions/`.
7. Add focused tests under `src/tests/extensions-*.test.ts`.
8. Add the event row to the operator guide (`docs-site/content/docs/(documentation)/guides/extensions.mdx`).

Run the extension test set:

```bash
bun run test:root -- src/tests/extensions-*.test.ts
bun run build:extension-types
bun run check:script-types
bun run e2e:tsc
bun run e2e --only extensions
```

## Native tool calls

`POST /api/tool-hooks` (`src/http/tool-hooks.ts`) carries a harness built-in tool call (bash, read, write, edit) from a worker shim into the same tool events.
One route, discriminated by `phase`:

| `phase` | Event | Response |
| --- | --- | --- |
| `pre` | `pre.tool.call` with `requestInfo.callOrigin: "native"` and `requestInfo.harness` | 200 `{action:"continue"}`, `{action:"modify", args}` or `{action:"block", reason}` |
| `post` | `post.tool.call`, observe-only | 202 at once; handlers run after the response |

- Only extensions whose manifest `toolSources` includes `"native"` receive these calls.
- The route runs `scrubObject` over the whole body at entry, so handlers, `extension_runs` rows and logs see `[REDACTED:<name>]`, never the secret.
- A `modify` whose args contain a `[REDACTED:` marker is rejected with an `extension_runs` error row and the call continues with its original args, so a placeholder never executes.
- Shims must also run `scrubObject` worker-side before the POST. The server scrubber knows only the API's own env values and structural patterns, not a worker's per-task credentials.
- `GET /api/tool-hooks/status` answers `{ native: boolean }`: true while an enabled extension takes native calls. Shims cache it for 30 s and skip the POST while it is false.
- Claude, Codex, pi and opencode all call the route. Per-harness wiring, block and rewrite support, and the fail-open rules: [harness-providers.md § Native tool interception](./harness-providers.md#native-tool-interception). The black-box proof is `scripts/e2e/scenarios/native-tool-hooks.ts`.
- A native `post` report carries the result clipped to 64,000 characters. A body over the route's 2 MB limit is refused and that call is not intercepted.

## Version 1 boundaries

- Tool events cover agent-facing MCP calls, and native calls a worker reports through `POST /api/tool-hooks`.
- Slack route events cover the Slack message handler only.
- Heartbeat events cover remediation after stall classification only.
- Worker runtime hooks do not run.
- Extensions install from the catalog. Inline bundles are rejected unless `EXTENSION_ALLOW_INLINE_INSTALL` is on.
- A bundle needs at least one asset. It can contain hooks, scripts, schedules, workflows, skills, and agent profiles.
- No connections, config defaults, KV seeds, pages, apps, prompt templates, task templates, or `requires.repos`.
- No `lifecycle.setup` or `lifecycle.teardown`, and no `permissions`.
- No marketplace or remote install.
- Schedules can target only a `script`.
- Skills are never swarm-scope, and extensions do not install them on agents.
- The dashboard has no upgrade drift view. Skipped assets appear only in the API response.
- Scheduled script runs do not check extension hook state.
- The loader supports only one hooks file and no relative imports.
- Bun retains imported modules in its registry after source disposal.


## Optional hooks and runtime permissions

A package needs hooks or at least one asset. Omit `assets.hooks` for a package that contains only assets.
For example:

```yaml
name: report-tools
description: Report scripts
version: 1.0.0
runtime: api
assets:
  scripts:
    - name: report-tools-count
      description: Count report items
      file: scripts/count.ts
```

Supply every referenced file. Do not supply an unused `hooks.ts` file.
A package without hooks accepts only an empty configuration.
Clear existing configuration before activating a version without hooks.
An operator can also send `config: {}` during reinstall to clear settings and remove hooks together.
Configuration edits use the active hooks schema, even when a newer draft exists.

An enabled installation executes as `{ kind: "extension", extensionId, version }`.
The server creates no agent and grants no Lead or operator authority.
The original installer remains the creator. Asset ownership comes from the exact package relationship.
Direct script calls retain the actual caller's permissions. Copies receive no package authority.

Every package can use `kv-get`, `kv-set`, `kv-incr`, and `kv-delete` in its own installation namespace.
The following grants require verified bundled content. A matching name grants nothing.

| Package | Additional operations |
|---|---|
| `task-digest` | `get-tasks` |
| `notify-on-complete` | `slack-post` |
| `sql-admin-only` | `db-query` |
| `comms-adherence-gate` | `db-query`, shared state in `ext:comms-gate` |
| `slack-reply-gate` | `system-one-decide`, shared state in `ext:slack-reply-gate` |
| Other packages | None |

Inline packages support their own state operations. Other SDK calls return a permission denial.
To grant other operations, review the source and add it to the server's bundled catalog and permission policy.
This change requires a server release.
The catalog and version detail list supported operations before activation.
An update that adds an operation stays inactive until an authorized caller activates that version.
Removing hooks does not change the supported operations.

Managed schedules and workflows verify the enabled parent, active version, exact asset ID, and declared target before execution.
A sub-workflow must belong to the same active installation as its parent.
For a static reference, install the child first and use its workflow ID in a package update.
The engine checks the child at run creation, including scheduled runs and dynamic references.

Extension workflows support `agent-task`, `code-match`, `foreach`, `property-match`, `sub-workflow`, `swarm-script`, `validate` and `wait`.
A real worker executes each agent task. The task retains the originating installation and version.
Use schema or presence checks for validation. Prompt validation and direct notification nodes require operations outside the ordinary extension policy.
Scripts must remain unchanged package assets. Child workflows must belong to the same active installation.
Pending runs retain a distinct principal record that older readers reject.
Retries and resumed steps refuse stale versions and disabled packages.
Each script run receives a temporary credential without worker credentials or deployment bindings.
The server revokes that credential when the run ends.

Permission records contain the installation ID and version. Script records also identify the run or workflow step.
The extension run history distinguishes the runtime version from an initiating agent.
The initiating agent is the agent whose own request caused the event, such as a tool call, an MCP `send-task` or a REST request with an agent identity.
The run log never uses the task's assignee or stored creator as the initiator.
It names the assignee only for task progress and for a completion, failure or skip that the assignee reported.
A person, an integration, a workflow or the system leaves the field empty.
`pre.schedule.fire` and `post.schedule.fired` leave the field empty, also when an agent asks for a run-now. The run log does not record that agent.
When a fire creates a task directly, its `pre.task.create` run also leaves the field empty. These runs never name the schedule's creator.
Runs that earlier releases recorded can show the assigned agent for these events.
Durable event origins preserve recursion control after restart and uninstall.

These SDK checks do not sandbox trusted hooks. Hooks execute inside the API process.
Review imports, direct network requests, and module side effects before activation.

## Legacy identity conversion

An installation with a legacy runtime link cannot run before ownership conversion.
Check the installation status and error before you retry. Never clear a link or delete an agent by name.
The server moves legacy state to the installation namespace and retains the original installer.
The server retains evidence of each verified relationship with the ownership decision.
Only a committed conversion permits cleanup. The server retries blocked candidates on later starts.

Cleanup checks for an offline, unbound identity and refuses to delete dependent data.
It preserves uncertain subscriptions. Automatic subscriptions need an unchanged default and a link from the original creation interval.
If the first conversion cannot verify a link, the identity stays inactive for review.
Cleanup archives verified default links and the identity before deletion. It preserves historical actor IDs.
The public delete guard remains active. Normal restore refuses retired extension identities.

### Schedule targets and setup

A schedule declares exactly one target and one timing mode:

```yaml
schedules:
  - name: reports-script
    script: reports-collect
    args: { format: json }
    intervalMs: 86400000
  - name: reports-workflow
    workflow: reports-summary
    cronExpression: "0 9 * * *"
  - name: reports-task
    task: tasks/report.md
    taskType: report
    tags: [report]
    modelTier: regular
    placeholders: [REPORT_NAME]
    requires: [github]
    intervalMs: 86400000
```

The manifest must declare the script and workflow targets in the same bundle.
Task targets read their prompt from the referenced Markdown file.
Only script targets accept `args`.
Only task targets accept `taskType`, `tags`, and a portable `modelTier` default.
The schedule field `profile` selects a local model profile. It does not select an agent profile.
Operators can select a worker and a local model after installation.
Worker changes recheck model compatibility.
Package updates retain the operator's model selection and parameter values.

Schedules and workflow files accept `requires` and `placeholders`.
Installation stores placeholders as required parameters and initializes `params` to an empty object.
Missing parameters, integrations, or targets prevent dispatch, including manual runs.
When setup is incomplete, enabling the package leaves the affected asset off.
Configure it through the schedule or workflow update endpoint and enable it explicitly.
A later package restart respects that disabled state.

A schedule run checks its execution settings again after task hooks finish.
If the settings changed, the scheduler discards the stale task without increasing the failure count.
A manual run of a managed schedule records the authenticated user as requester.
The extension remains the execution identity. Ordinary schedules retain their previous requester rules.
Managed task schedules also check compatibility between the model and the worker before insertion.
For example, a task file can contain `Write {{REPORT_NAME}}.`.
The scheduler renders the configured value before it creates the task.

### Reusable agent profiles

An agent profile stores defaults and files for a future worker.
It has no execution identity.
Installation, enablement, and updates create no worker, reserve no slot, and execute no setup script.
The optional `worker-profiles` catalog package includes the official Coder template:

```yaml
name: worker-profiles
description: Reusable worker profiles
version: 1.0.0
runtime: api
assets:
  agentProfiles:
    - name: worker-profiles-coder
      dir: profiles/coder
```

Each directory contains `config.json` in the existing worker template format.
The config declares a worker role, capabilities, capacity, and instruction files.
Supported file keys are `claudeMd`, `soulMd`, `identityMd`, `toolsMd`, `heartbeatMd`, and `setupScript`.
An absent or null key stores an empty field. Coder omits `heartbeatMd`.
Every declared path stays inside its profile directory. Undeclared files and unsupported defaults fail validation.
A profile cannot grant Lead status, choose an agent ID, bind a runtime, or install credentials.

The catalog build copies the official Coder files into a self-contained bundle.
The API reads that bundle. It neither reads the checkout nor fetches a remote template.
The remote `TEMPLATE_ID` flow remains separate.

Managed profiles retain their IDs across updates. Content changes increment an integer revision.
A staged draft preserves the active revision. A disabled parent makes its profiles unavailable for new workers.
Profile files remain inert. Worker creation needs separate authorization, and setup text needs explicit approval.
Package changes and removal never synchronize existing workers.
Uninstall removes pristine managed profiles and preserves independent copies and worker history.

### Create a worker from a reviewed profile

1. List profiles with `GET /api/agent-profiles`. Check `available` and `hasSetupScript`. The list omits file contents.
2. Read `GET /api/agent-profiles/{id}`. Review `agentDefaults` and `files`, including any setup text. Keep the revision from this response.
3. Send the ID and revision to `POST /api/runtime-pools/{id}/agents`. Use the pool ID in the path.

```json
{
  "name": "build-worker",
  "maxTasks": 2,
  "agentProfile": { "id": "<reviewed-profile-id>", "revision": 1 }
}
```

The caller needs both `agent_profile.read` and `runtime_pool.bind`. Profile editing uses a separate permission, `agent_profile.write`.
Worker settings override the profile defaults. The API renders the files with the new worker's details.
The example omits setup. To copy the reviewed script, set `agentProfile.includeSetupScript` to `true`.
With RBAC enabled, a user needs `agent.setup-script.write` for this choice. Only a later worker boot can execute it.
Setup placeholders expand to the selected worker values. Review the values and the resulting shell text before the first launch.
The template renderer does not quote shell arguments.
If the API returns 409, check the worker name and pool restrictions. For a changed or unavailable profile, preview the current revision before retrying.
The API saves the worker, context history and pool binding in one transaction.
The worker retains `sourceAgentProfileId` and `sourceAgentProfileRevision` after removal of the source.
The supervisor omits `TEMPLATE_ID`. The resolved config response sets `suppressTemplate` for copied workers.
It also sets `exportToEnv=false` on any resolved template row for that worker. The v2.19.4 entrypoint honors this field.
The entrypoint and runner discard the remote template, even if the deployment defines it without a config row.
Upgrade worker images before you create workers from profiles. Older images cannot suppress a deployment-only template without a config row.
The stored value and its export setting remain unchanged.
This rule includes a later agent-specific template setting. Edit the worker directly to change a copy.
A malformed profile appears as unavailable. Its preview returns 422. Other profiles remain usable.
To use the remote registry, specify `templateId` alone. Combining both selectors returns 400.
