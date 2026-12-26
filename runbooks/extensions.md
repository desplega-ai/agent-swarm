# Extension system

Operator guide: [docs-site guides/extensions.mdx](../docs-site/content/docs/(documentation)/guides/extensions.mdx).

Extensions are trusted TypeScript hooks that run inside the API server.
Each extension contains a manifest and the files it references.
An extension can have one API runtime hooks file (`assets.hooks`) and can ship scripts, schedules, workflows, skills, agent profiles, apps, and pages.
It needs a hooks file, at least one asset, or both.
Extensions install from the predefined catalog in `templates/extensions/`. With `EXTENSION_ALLOW_INLINE_INSTALL` on they can also install inline.
An admin can also install them from the remote registry (see [Install from the registry](#install-from-the-registry)).

## Lead activation and trust

Extensions are trusted in-process code with no host isolation. A lead that can
both install and activate an extension has code execution with API-server-process
privileges, including its filesystem, network, and secrets. Import checks,
TypeScript checks, SDK permissions, and handler timeouts are not a sandbox.

`EXTENSION_ALLOW_LEAD_ACTIVATION` defaults to `true` to preserve autonomous lead
lifecycle control. Operators who do not accept that trust must set
`EXTENSION_ALLOW_LEAD_ACTIVATION=false` (or `0`) in the **API server deployment
environment** and restart every API replica. This restores operator/dashboard-user-only
`extension.activate` access for enable, disable, and activate-version, across REST,
MCP, and the script SDK. It also denies lead-equivalent extension identities.
Any authenticated agent can install a draft, recorded under its `createdByAgentId`.
Workers can update and delete only their own extensions; enable, disable, and
activate-version remain denied to workers. Leads retain access to all extensions. This reserved key cannot be set through `swarm_config`, `set-config`,
or the dashboard; agents cannot turn the gate back on through those APIs.

The default accepts server-process execution by trusted leads as part of the
requested lifecycle feature. Restricting activation to a lead's own extensions would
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

`extension.write` is resource-scoped: workers may create extensions, stage new
versions of their own extensions, and PATCH or DELETE their own disabled extensions.
Leads, operators, and dashboard users keep access to all extensions. Reinstalling a
name owned by another agent (or by an operator) does not transfer ownership.
`createdByAgentId` stays the original creator; every version records its writer as
`changedByAgentId`. GET and `extension-list` expose the creator. The separate
`agentId` is the `ext:<name>` agent of a legacy installation (see [Identity modes](#identity-modes)), not its owner.

The Lead prompt lists the extensions that are on, one short line each (`system.agent.lead.installed_extensions`, without the built-in groups). While a newer version is staged, or after a rollback, the line holds only the name: nobody approved the text of a staged version. The worker reads them again for each task. An operator override with an empty body switches the list off.

A new install has `enabled=false` and `status=disabled`. It has no runtime agent:
it runs as the extension itself. Validation typechecks source without importing it,
so the hooks stay inert until a lead, operator, or dashboard user enables them.
Extension scripts are live from install. Extension schedules, workflows, and skills stay off until enable; see [Assets](#assets). A worker's subsequent version stays
inactive until someone activates it. A lead's version follows [An upgrade keeps its grants](#an-upgrade-keeps-its-grants). For enabled extensions, workers cannot PATCH
or change config/priority through reinstall: those changes reload live code.
They can stage code-only versions without replacing the active snapshot.

## Lifecycle

### Install from the catalog

`POST /api/extensions/install` takes `{ template, priority?, config? }` for a catalog extension.
`template` names a directory in `templates/extensions/`.
A body with `manifest` or `files` returns 400 `inline_install_disabled` unless inline install is on (see below).
An unknown template returns 404 `extension_template_not_found`.
`GET /api/extensions/catalog` lists the templates with asset counts, README, installed state, and each extension's resolved `listing`.
`GET /api/extensions/catalog/{name}` returns one catalog extension with the same fields plus `manifest` and `files` (404 when unknown), with the same read permission as the catalog list.
The `extension-catalog` MCP tool lists the templates with asset counts and installed state.
`extension-search` (`src/tools/extension-search.ts`) ranks the catalog and the registry list together for agents and gives the marketplace link. The Lead line `system.agent.lead.extensions` points to the `extension-discovery` skill, which holds the rules. While `AS_FF_MARKETPLACE` is `false` (default: on), the line and the skill are hidden, and the tool gives built-in results with no link (`isMarketplaceEnabled` in `src/utils/env-flag.ts`).
The dashboard catalog page is `/settings/extensions/new`.

The install route performs these checks:

1. Look up the template in the embedded catalog.
2. Authorize the creator or owner.
3. Parse the manifest with `ExtensionManifestSchema`. Reject unsafe file paths, missing referenced files, and unreferenced files. A skill directory may hold only `SKILL.md` and `files/**`.
4. Reject the worker runtime.
5. Reject relative, unapproved, and computed imports in the hooks file. An extension without hooks skips steps 5 and 6.
6. Typecheck the hooks file against `swarm-extension.d.ts`.
7. Preflight every asset outside any transaction. Scripts: import allowlist, typecheck, signature, and args schema. Workflows: parse with `ExtensionWorkflowFileSchema`, check the name prefix, and run `validateDefinition` against the executor registry. Schedules, after the workflows: timing, a workflow target names a workflow file of the extension, and a task prompt is not empty and holds no text that the secret scrubber would mask (the stored prompt would then never match the extension). Skills: parse the `SKILL.md` frontmatter and check the name prefix.
8. In one transaction, recheck worker ownership, store the extension and an immutable version snapshot, and ensure the `ext:<name>` agent of a legacy installation only. Write the assets in the same transaction when the installed version is active.

Any failure writes nothing.
An asset name that already belongs to a script, schedule, workflow, or skill outside this extension fails install with 400 `extension_validation_failed`.
The skill check covers every scope, so an extension skill never shadows an agent or swarm skill.
The response adds `assets: { created, updated, skipped, deleted, detached }`.
`assets` is `null` when the installed version is staged, not active.

An MCP install uses the same REST route.
A new install stores a disabled draft. Agent updates store inactive versions of existing extensions.
A lead, operator, or dashboard user can enable the draft with `extension-enable`.
The MCP and script SDK surfaces also expose `extension-disable`, `extension-activate-version`, and `extension-delete`.
Deletion requires disabling the extension first; workers may delete their own disabled extensions.

### Install the same content again

A repeated install, and a boot, of content that is installed and active writes no row. It still runs every check of the asset rows, so it repairs what it repaired before. Three steps are skipped:

- The typecheck and the args schema extraction of a script. The content hash must equal the installed one. The script must also be managed under its asset ID, with the same source and the hash that the extension wrote. A deleted or edited script gets the full check. A `replaced` script is the operator's: its extension source is not checked, because it is never written. An args schema that is missing gets another extraction.
- The update of the extension row, when priority, config and active version stay the same.
- The update of the enabled state, when the row is enabled, with no error and no failures. The hooks load again as before.

Asset metadata, hook loading, missing grants, pending enables and staged versions are never skipped. A legacy installation still refreshes its `ext:<name>` agent.
A script of unchanged content is not checked against the types of a newer image. Its next content change checks it.
A built-in extension takes its manifest version from the swarm release. When only that version differs, the install keeps the stored manifest, so a release alone stores no new version.

### Manifest format

A template directory holds exactly one `manifest.yaml`, `manifest.yml`, or `manifest.json`, and exactly one `listing.json`, `listing.yaml`, or `listing.yml`.
`packages/extensions/src/manifest-format.ts` parses YAML with `Bun.YAML.parse`.
The directory name must equal the manifest `name`.
Every file the manifest references must exist.
The generator embeds the directory's `README.md`.
It validates the listing against `ExtensionListingSchema`, verifies every listed hook event and asset name against the extension, and computes `publisher`, `verified`, `source`, `events`, `operations`, `assets`, and `contentHash`. The listing is excluded from `bundleContentHash`.

`templates/extensions/manifest.schema.json` is the JSON Schema for editors.
A YAML manifest references it with `# yaml-language-server: $schema=../manifest.schema.json`.
A JSON manifest references it with `"$schema": "../manifest.schema.json"`.

The manifest can declare six asset lists besides `hooks`:

- `assets.scripts[]`: `name`, `file`, `description`, and optional `intent` (defaults to `description`).
- `assets.schedules[]`: `name`, optional `description`, exactly one target, exactly one of `cronExpression` or `intervalMs`, optional `timezone` (default `UTC`), and optional `placeholders` and `requires`. The target is one of:
  - `script`: a script declared in `assets.scripts`, with optional `args`.
  - `workflow`: the `name` of a workflow file of the extension.
  - `task`: the relative path of a Markdown (`.md`) file that holds the prompt of the agent task. Optional `taskType` (a lowercase slug, not a type the swarm reserves such as `deferred` or `resume`), `tags`, and a portable `modelTier` that the schedule starts with.
- `assets.workflows[]`: `file`, the relative path of a YAML or JSON workflow file.
- `assets.skills[]`: `dir`, a relative directory that holds `SKILL.md` and optional `files/**`.
- `assets.agentProfiles[]`: `name` and `dir`, a relative directory that holds a template `config.json` (the format of `templates/official/<name>/config.json`) and the files its `files` map declares. See [Agent profiles](#agent-profiles).
- `assets.apps[]`: `file`, the relative path of a Swarm App export (`swarm-app-bundle/v1`, JSON or YAML). See [Apps](#apps).
- `assets.pages[]`: `name` (the slug), `title`, `file` (the relative path of an `.html` or `.svg` file), and optional `description` and `theme` (a theme preset ID). See [Pages](#pages).

A workflow file matches `ExtensionWorkflowFileSchema`: optional `$schema`, `name`, optional `description`, `definition`, and optional `triggers`, `cooldown`, `input`, `triggerSchema`, `placeholders` and `requires`.

`placeholders` names the parameters an operator must set in the asset's `params` (stored as `requiredParams`). A name starts with a letter and holds only letters, digits and `_`. `{{NAME}}` in the content renders the value at run time. `requires` names the integrations that must be set up (`slack`, `github`, `linear`, `jira`, `gsc`, `agentmail`, `agentfs`). A run waits (`needs_setup`) while a parameter or an integration is missing, on a timer and on run-now. An extension never names a deployment's agent ID or model profile: `targetAgentId`, `model`, `profile`, `modelGroup` and the timing stay operator settings.
The name comes from the file, not the manifest.
A skill's name comes from the `SKILL.md` frontmatter.
Each file under `<dir>/files/` becomes a skill file, with its path relative to `files/`.

Optional `toolSources` picks which tool calls reach the extension's `pre.tool.call` and `post.tool.call` handlers: `"mcp"` (swarm MCP tools) and `"native"` (harness built-ins). It defaults to `["mcp"]`, so an existing tool gate never receives a `bash` call it was not written for.

`ExtensionManifestSchema` adds refinements on top of the shape:

- Every script, schedule and agent profile name starts with `<extension name>-`.
- A schedule has exactly one target. A `script` target must be declared in `assets.scripts`. A `workflow` target starts with `<extension name>-`. A `task` target is a `.md` file.
- A schedule declares no field of another target: `args` only with `script`, and `taskType`, `tags` and `modelTier` only with `task`.
- A schedule sets exactly one of `cronExpression` or `intervalMs`.
- Names do not repeat within a kind, and `tags`, `placeholders` and `requires` do not repeat a value.

The workflow `name` and the `SKILL.md` frontmatter `name` must also start with `<extension name>-`.
Those names live in the asset files, so the manifest schema cannot check them.
The catalog generator (`src/extensions/catalog-build.ts`) and install preflight check them instead.
The JSON Schema does not contain any of these rules.
The catalog generator and install enforce them.

### Setup

`setup` is optional and not an asset. A manifest without it keeps its content hash. It is a strict object with fixed keys, not a list of steps: `script` and `task`. An empty `setup` or an unknown key is refused. The script runs first, then the Lead gets the task.

```yaml
name: competitor-radar
setup:
  script:
    name: competitor-radar-prepare
    args: { days: 7 }
  task: prompts/setup.md
```

#### Shown before the enable

`GET /api/extensions/{id}`, the catalog items and `GET /api/extensions/registry/{name}` answer `setup`:

| Answer | Meaning |
|---|---|
| `{ script: { name } }` | Only a script runs. |
| `{ task: "<prompt text>" }` | Only the Lead gets a task. |
| `{ script: { name }, task: "<prompt text>" }` | The script runs, then the Lead gets the task. |
| `task: null` in one of these | The Lead gets a task, but the text could not be read. |
| `null` | No `setup`, or nothing of it is left to do. |

- **Installed extension.** The answer is what is left for the next enable of the active version: no script after it succeeded, no task after the Lead got it. The task comes from the same function that creates it.
- **Registry extension.** The detail reads the files of the latest version and checks their content hash, only when its manifest has `setup.task`.
- **Dashboard.** It names the script and shows the prompt as plain text, never as Markdown or HTML: it comes from a third party.

#### Setup script

`setup.script` names a script of `assets.scripts`, with optional fixed `args`. The first enable runs it once (`src/extensions/setup-script.ts`).

- **Identity.** It runs like the other scripts of the extension (`ownScriptBinding`): as the extension, with only its runtime grants, no secrets (except for an installation that moved from legacy mode, see "Script credentials after the move"), only while its content is unchanged since install, for at most 60 seconds. The person who enables lends it no rights. So grant the operations it needs before the enable.
- **In the background.** The enable answers at once, with `setupScript.status: running`. `extensions.setupScript` (migration 471) holds the state: status, script run ID, lease and error.
- **Success.** The server creates the setup task, if there is one. The script never runs again for this installation, also not after an upgrade that changes it. An upgrade that adds `setup.script` runs it when that version loads.
- **Failure.** No setup task. The extension stays enabled. `setupScript.error` and a `lifecycle.setup-script` entry with `action: "error"` in the run log say why. Retry: enable the extension again (also when it is already enabled), or restart the API.
- **Once.** A run claims the state with a compare-and-set and a 90 second lease, so concurrent enables and API processes start one run. A disable forgets the run in progress. A clean API stop ends the lease, and the next start runs the script again. After a crash, a start or a reload poll runs it again once the lease is over.
- **Safe to repeat.** A crash can come after the script did its work and before the server stored the result. Then it runs twice, so write it so that a second run does no harm.

#### Setup task

`setup.task` names a Markdown (`.md`) prompt file of the extension.

The first time the extension is enabled, the Lead gets one task with that prompt (`src/extensions/setup-task.ts`). No hook and no runtime grant are needed. Install and activation refuse an empty prompt and one that holds text that looks like a secret.

- **Once per installation.** `extensions.setupTaskId` (migration 470) holds the current setup task. Only a person replaces it (see "Run again"). Enable claims it with a compare-and-set in the transaction that creates the task, so disable and enable, an upgrade, an API start and concurrent enables create no second one. An uninstall and a new install is a new installation. An upgrade that adds `setup.task` to an installation that never got a task creates it when that version loads.
- **Identity.** The rules of an agent-task schedule: the extension is the creator, the text starts with the sender line, no requester, never memory. Its tags are `extension-setup` and `extension:<name>`. Other extensions' `pre.task.create` hooks judge it with the origin `extension:<name>`: they can block or edit it, and the Lead stays the assignee. A dashboard user who enables with a user token is recorded in the task's `created_by` audit column, not as requester, so the task borrows no rights or connections of that person.
- **Failure.** No Lead, a blocking hook or a failed write does not fail the enable. The run log gets a `lifecycle.setup-task` entry with `action: "error"`. Retry: enable the extension again (also when it is already enabled), or restart the API.
- **Approval.** The Lead can call `request-human-input` from the task. The answer arrives as a `hitl-follow-up` task of the Lead, a child of the setup task. A request without a timeout is cancelled after `APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS` days (default 7) with no follow-up task.
- **Notification.** A request from the setup task, or from a task below it, sends the person who enabled the extension a card with the link: a Slack DM, or Telegram when the person has no linked Slack account (`setupApprovalNotifications`). That person is the `created_by` of the setup task. Only the agent assigned to the asking task triggers it. The task gets no requester and no rights of that person. Nothing is sent when no person is known (an API key, an agent, or a task first created at an API start), the person is not active, or has no linked account. The request stays on the extension page and the dashboard.
- **State.** `GET /api/extensions/{id}` returns `setupState`: the running or last task, the pending or newest approval request, and `canRunAgain` (`src/extensions/setup-state.ts`). The extension page shows them and `extension.setupScript`.
- **Run again.** `POST /api/extensions/{id}/setup/run` (permission `extension.activate`, the "Run setup again" button) runs what is left, on the same path as the first run. The extension must be enabled. A `setup.script` that has not completed runs again, unless it is running (the `setupScript` compare-and-set starts one run). A completed script never runs again. Else the call creates a new task, when no task of the setup is still open and no approval pending. Then one of these must hold: the newest approval request was cancelled or timed out, the task that finished last failed or was cancelled, or there is no task yet. A rejection does not count: a person answered and the Lead got the answer. Concurrent calls start one script run or create one task: the create replaces the old ID with a compare-and-set.
- **Apply.** The Lead writes the approved values with `update-schedule` (`params`, `enabled: true`). Both are operator settings, so the schedule stays managed. Scripts have no settings: values that a script needs go in the schedule's `args` as `{{NAME}}`, rendered from `params`.

### Add a predefined extension

1. Create `templates/extensions/<name>/` with one manifest, one `listing.json` (or `listing.yaml`), the hooks file if it has one, any script, workflow, and skill files, and a `README.md`.
2. Add the `$schema` reference to the manifest and listing file.
3. Start every script, schedule, workflow, and skill name with `<name>-`.
4. Run `bun scripts/extensions/install-template.ts <name> --validate-only` to check the working-tree template.
5. Run `bun run build:extension-catalog` (validates the listing and computes server-owned fields) and commit `src/extensions/catalog.generated.json`.
6. Add a row to `templates/extensions/README.md`.
7. Rebuild the API. The binary embeds the catalog and never reads `templates/` at runtime.

`templates/extensions/task-digest/` is the reference extension with assets.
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

### Built-in extension groups

Every seeded script, skill, workflow, and schedule belongs to one built-in extension in
`src/be/extensions/builtin-groups.ts`. `src/be/extensions/builtin-catalog.ts` composes their
in-memory catalog entries (`manifest`, `files`, and `BuiltinAssetMetadata`) from the embedded
seed sources. Whenever you add, rename, or retire a seeded asset, update
`src/be/extensions/builtin-groups.ts` and run `bun run check:builtin-extension-groups`
(`--print` prints the full grouping table). The seeders are the default boot path. The boot
installer below replaces them behind a switch.

### Boot installer of the built-in extensions

Experimental, off by default. `BUILTIN_EXTENSIONS_INSTALL=true` makes the API install the six built-in extensions at boot (`src/be/extensions/builtin-install.ts`) in place of the script, skill, workflow and schedule seeders. The agent-fs and app seeders still run. With the switch off, a swarm that has no built-in extension boots as before.

What a boot with the switch on does, for each of the six extensions:

| State | With the switch on |
|---|---|
| The extension is not installed, and the swarm has none of its assets | Installs it |
| The extension is not installed, and the seeders (or a user) wrote its assets | [Adopts](#adoption-of-an-existing-swarm) them, and installs it |
| The extension is installed (its row has `source: "builtin"`) | Updates it to the content of the release. Unchanged content writes nothing |

One rule keeps the installer and the seeders apart, with the switch on or off: the seeders never write an asset that a built-in extension tracks. They write all other built-in content, for example the content of an extension that failed to install.

- Order: `swarm-core` first, then the optional extensions. Checks run before the transaction. Then one transaction for each extension writes its version and assets, and enables it.
- Failure: that extension keeps its previous state, and the boot continues. If `swarm-core` fails, the others are deferred. The log names what is missing, with the prefix `[builtin-extensions]`. The run log has an entry `lifecycle.boot-install.failed` or `lifecycle.boot-install.deferred`, on the extension itself or on `swarm-core`. With neither installed, only the log has it. The seeders keep serving the content of an extension that is not installed. The next boot tries again, and adopts what the seeders wrote.
- Identity: assets have no creating agent and no creating user, as seeded assets do. See "Execution rules of built-in assets".
- Seed switches: `SEED_SCRIPTS_ENABLED`, `SEED_SKILLS_ENABLED`, `SEED_WORKFLOWS_ENABLED` and `SEED_SCHEDULES_ENABLED` leave out that kind and keep what is there. `SEED_AUTOMATIONS_ENABLED` decides whether a new workflow or schedule arrives on. A schedule is not created while the kind of its target is off and the target is missing.
- Several API processes: on SQLite the write transactions are serial, so the second process finds the extension and writes nothing. On PostgreSQL only one API process can hold the database.
- `bun run seed:scripts` never installs an extension. It skips each asset that a built-in extension tracks.

Differences from a seeded swarm:

- `GET /api/extensions` lists the six extensions, and their assets are locked. An edit needs a detach, and a built-in asset refuses a detach.
- One bad script fails its whole extension. The seeder skips only that script.
- An update moves the cron of a schedule that the operator did not change. The seeder never does. If the schedule kind was off during the release that changed the cron, the schedule keeps its old cron.
- An update that changes the timing of a schedule whose time zone is a parameter without a value turns the schedule off.

#### Adoption of an existing swarm

At the first boot with the switch on, each built-in extension takes over the seeded rows that it ships (`src/be/extensions/builtin-adopt.ts`). It does this in its own install transaction, before the install writes an asset. The adoption itself writes only tracking rows (`extension_assets`). IDs, content, settings and history of the assets stay. If a row has the content of an older release, the install then updates it, as each later update does.

This changes the swarm. Back up the database first. After the adoption, the API refuses an edit of the content of a `manage` asset (409). Cron, time zone, on or off and the other operator settings stay open.

```
[builtin-extensions] swarm-core adopted seeded assets: manage=41 keep-copy=1 create=0
[builtin-extensions] keep-copy script "json-query" (<id>): its content was edited
[builtin-extensions] swarm-core installed: created=0 updated=0 retired=0 detached=0 user-modified=1
```

The log has names, IDs and fixed reasons only, never content or values.

| Outcome | When | Later |
|---|---|---|
| `manage` | The live content is what the seeder wrote, in this release or an older one. Operator settings may differ: cron, interval, time zone, on or off, placeholder values, and the input, description, triggers and cooldown of a workflow | The extension manages the row, and it keeps these settings |
| `keep-copy` | The content was edited, there is no proof that the seeder wrote it, or a file import writes it | The row stays the user's own (tracked as `replaced`), and updates skip it. If the user deletes it, it is not created again |
| `create` | No live row has the name | The extension creates it |
| `conflict` | Another extension manages the row, or has the name of the built-in extension | The built-in extension is not installed. See below |

The proof is the hash in `seed_state`, or a hash in `adoptHashes` of the seeded script. The seeders' own comparison decides (`Seeder.upstreamHash`, `isPristineSeed`), with two additions:

- That hash covers `params`, so a row with a placeholder value looks edited to the seeders. The adoption compares a copy that has the original `params`.
- It does not cover everything that the extension would own. So the adoption also checks the description, intent, `fsMode`, scratch flag and executor of a script (`scriptMetadataAsSeeded`), every other field of a skill except on or off (`skillMetadataAsSeeded`), and that a schedule still recurs. An older description of a script counts as seeded when the script version that the seeder wrote has it.

Cases that are `keep-copy` on purpose:

- A row with no `seed_state` record, also when it equals the current content. The seeders record an equal row at each boot, so this case is rare.
- A schedule with changed tags: the seed hash covers them.
- A schedule whose script or workflow its extension would not manage. A built-in schedule does not fire such a target (see "Execution rules of built-in assets"), so it would stop with no notice. This also holds when the target has a creator, when the kind of the target is switched off, and when the schedule itself is missing: then it has no live row, and it is not created.

Other rules:

- Conflict: it stops only its own extension. The log and the run log name the asset and the other extension, and the seeders keep serving the content. To resolve it, detach or uninstall the asset in the other extension, and restart the API.
- Conflict in `swarm-core`: the five others need `swarm-core`, so nothing is adopted. The swarm stays a seeded one until an operator resolves the conflict.
- Stop in the middle: each extension is adopted in full or not at all. An extension is adopted when its row exists. The next boot continues with the others.
- Kind switched on later: a kind that a `SEED_<KIND>_ENABLED` switch leaves out is not adopted. The first boot with that kind on classifies it by the same rules. If an operator disabled the extension in the meantime, the assets that join it are turned off too. The enable restores them.
- Merge base: an update merges the operator settings against the stored version that has the content of the row. A row with the content of an older release has no such version. In its first update the live settings win, and only new input keys of a workflow and the tags of a schedule come from the package. After that, the normal three-way merge applies.

Only a global script and a swarm skill with no owner count. An agent's own script or skill with the same name is another row.

#### Turn the switch off

The six extensions stay installed and enabled, and still lock their assets. The assets keep the version they have, and they keep running. A release does not update them while the switch is off. The seeders still create built-in assets that no extension tracks, for example a new script of a later release. Each boot logs a warning about this. With the switch on again, the installer updates everything and adopts what the seeders added.

To go back to a seeded swarm:

1. Set the switch off and start the API once. It records the content of the managed assets for the seeders (`seed_state`).
2. Stop the API and back up the database.
3. Delete the extension rows. The assets stay, with their settings and history:

```sql
PRAGMA foreign_keys = ON; -- SQLite only: the sqlite3 shell has it off, and the delete must cascade
DELETE FROM extensions WHERE source = 'builtin';
```

4. Start the API with the switch off. The seeders update the assets again, and leave the edited ones alone. An asset that was deleted is created again, as on every seeded swarm.

### Built-in extensions and reserved names

Six extension names are reserved for built-in extensions in `src/be/extensions/install-policy.ts`: `swarm-core` (required), `swarm-dev-workflow`, `swarm-dreaming`, `swarm-reports`, `swarm-github`, and `swarm-integrations`.

- New catalog or inline installs under a reserved name fail with 409 (over HTTP and MCP). A pre-existing non-built-in row under one of those names keeps working and can still be upgraded, patched, disabled, and uninstalled.
- Rows with `source: "builtin"` are read-only over HTTP and MCP: install/upgrade overwrites, `PATCH /api/extensions/{id}`, `DELETE /api/extensions/{id}`, `POST /api/extensions/{id}/activate-version`, `PUT`/`PATCH`/`DELETE /api/extensions/{id}/runtime-grants`, and `POST /api/assets/{kind}/{id}/detach` all fail with 409 and write nothing.
- Optional built-in extensions can be disabled and re-enabled over HTTP and MCP. Required `swarm-core` refuses `POST /api/extensions/{id}/disable` with 409.
- Read routes stay open and unchanged. `GET /api/extensions` and `GET /api/extensions/{id}` report `source`. `GET /api/extensions/catalog`, versions, runs, and `GET /runtime-grants` do not carry it: read `source` from the extension itself. No HTTP or MCP caller can set `source: "builtin"`.

### Execution rules of built-in assets

An unedited asset of a built-in extension runs with the rules of a seeded asset that no extension owns. `restrictedAssetOwner` (`src/extensions/principal.ts`) decides this at each run. The proof comes only from stored state (`isVerifiedBuiltinAsset`, `src/extensions/managed-run.ts`):

1. The extension has `source: "builtin"` and is enabled.
2. Its tracking row manages this asset ID and name.
3. The live content is what the installer wrote.
4. A stored version of the same extension ships that content, and the caller runs that content. It can be an older version: an upgrade with `SEED_SCRIPTS_ENABLED=false` or `SEED_WORKFLOWS_ENABLED=false` activates a new version and leaves those assets as they are. Only a `builtin` install can write a version of a built-in extension (`installExtension`, `src/be/extensions/db.ts`).

| Asset | With the proof | Without the proof |
|---|---|---|
| Script (`app-sync-run`, the heartbeat gate, a workflow node, an app, a script API) | runs as its caller. A scheduled `app-sync-run` syncs in-process | refused |
| Schedule | fires as a creator-less schedule, when its extension manages the target too | the rules of an ordinary extension: refused when edited |
| Workflow, started by an agent or a person | runs as the agent that started it, inline script nodes included | runs as the extension, so an edited workflow cannot run a script |
| Workflow, fired by a creator-less schedule | runs as the Lead, while it has no install params | does not fire |

A built-in schedule does not fire a script that its extension does not manage, or a workflow that its extension does not manage and that has no `createdByAgentId`. Such a run would have the operator key, and any worker can edit a `replaced` workflow. A workflow with a creator runs as that agent.

A `replaced` asset is the user's own content and follows the rules for user content. An ordinary extension (`legacy`, `catalog`, `inline`, `registry`) never gets these rules, whatever its names or content.

### Assets

`src/be/extensions/assets.ts` owns asset writes.
Migration `159_extension_assets.sql` adds the `extension_assets` provenance table: one row per asset the extension created.
`seededHash` is the hash of the extension content that install wrote. It excludes operator settings (`@desplega/extensions/operator-fields`).
A live asset whose extension content still matches is pristine. An operator setting, such as a schedule's cron, does not make it edited.
`state` (migration `461_extension_asset_state.sql`) is `managed` or `replaced`.
The managed lock (below) refuses an extension-content edit through the API, so a row becomes `replaced` by a detach, or by an upgrade that finds an edit made before the lock (an older release, a direct database write). From then on, no upgrade writes that asset, no uninstall deletes it, and extension enable and disable leave it alone. An agent profile never becomes `replaced` (see [Agent profiles](#agent-profiles)).
`replaced` never returns to `managed` automatically, not even when the content matches the extension again.
To give the asset back to the extension today, delete or rename the copy, then delete its tracking row with SQL (`DELETE FROM extension_assets WHERE id = '<row id>'`) and activate the version again: the next activation creates a new managed asset. Uninstall and a new install also work: uninstall keeps the copy, so rename or delete it before the install.
Assets are matched by name and then by `assetId`: a same-named asset with another id (the original was deleted and recreated) is not the extension's. An upgrade fails on it as a name collision, and uninstall leaves it alone.
A tracked `assetId` that lives under another name was renamed by a user. The next upgrade marks the row `replaced` and does not recreate the old name, so two copies never run. Enable and disable skip it, the lock does not apply to it, and it has no `managedBy`.
`enabledBefore` holds the schedule, workflow, or skill state to restore at the next enable.

Each kind is an adapter in `assets.ts`. The hash covers these fields:

| Kind | Hash covers (extension content) | Settings (`OPERATOR_FIELDS`, merged on upgrade) |
|---|---|---|
| Script | Source, description, intent, signature, args schema, and `fsMode` | `key` |
| Schedule | Name, description, target (`targetType`, workflow name, task template, script), args, the task type of a `task` target, `requiredParams` and `requires` | Cron, interval and timezone (one timing setting), `params`, `priority`, `targetAgentId`, `model`, `modelTier`, `profile`, `modelGroup`, `tags`, `key` |
| Workflow | Name, definition, `triggerSchema`, `requiredParams` and `requires` | Description, triggers, cooldown, input, `params`, `dir`, `vcsRepo`, `key` |
| Skill | Every field an update can change except the enabled flag, plus every bundled file | None |
| Agent profile | Name, description, and the payload (defaults and file text) | None |
| App | Name, description, and the parsed definition with each script reference as the extension script name, and each reference to an installed extension page as `page:<name>` | None |
| Page | Slug, title, description, content type, body, and theme | `key`, `authMode` (with its password) |

The enabled flags (`enabled`, `isEnabled`) and the schedule's next run are lifecycle state, not settings (`LIFECYCLE_FIELDS`). Extension enable and disable manage them.

A field that only some schedules declare (the workflow name, the task type, `requiredParams`, `requires`) is absent from the hash when the schedule does not declare it or holds an empty value, so the extension hash of a schedule or workflow in the older shape stays the same. A workflow target hashes the workflow `name`, never its ID: the ID differs per deployment. The schedule row stores the ID of the installed workflow. A schedule whose stored workflow ID resolves to no workflow fails the next install or activation as a conflict (400 `extension_validation_failed`): delete or detach the schedule first. The task type counts as extension content only for a `task` target. The `modelTier` and `tags` of a `task` target are settings: the extension seeds them, and the operator can change them. `tags` are a setting on every target.

An upgrade writes the new extension content and a three-way merge of each setting (`mergeSettings` in `@desplega/extensions/operator-fields`).
The merge base is the stored version that wrote the row: the version whose item hash is the row's `seededHash`, read from `extension_versions`. When versions share that hash, the version active before the upgrade wins. A rollback (activating an older version) therefore merges against the newer version.
A setting's seeded value is the value the version declares (cron, interval, timezone, model tier, tags, workflow description, triggers, cooldown, input), else the value create leaves (the default key, `params` `{}`, `priority` 50, `tags` `[]`, otherwise null).
A setting whose live value still equals its seeded value takes the new version's value. A setting the operator changed keeps the operator's value.
The schedule timing (cron, interval, timezone) merges as one setting, because a timezone sets the hour of a cron. The workflow input merges per key: a key the new version adds is added, a key the operator removed stays removed, an unchanged key takes the new value, and a key the operator changed keeps its value.
Uninstall, and a new version that drops an asset, delete only an asset whose extension content and every setting are unchanged against the version that wrote it. Any other asset is detached and kept, as before.

#### Managed lock and detach

`src/be/resources/gates.ts` holds the lock: `lockPackageFields` and `lockManagedAsset`. Each resource operation (`src/be/resources/{schedules,workflows,scripts,skills,pages}.ts`) calls it after the RBAC check and before the write, in the same transaction. The page operations are the exception: they open no transaction, because a failed version snapshot must not abort the page write.
It applies only when `findAssetOwner(kind, assetId, name)` (the extensions repository) returns a `managed` row: the kind, the id and the live name all match.

| Asset | Write | Result |
|---|---|---|
| `managed` | Changes an extension field (`PACKAGE_FIELDS`) or a lock-only field | 409 `managed_by_extension`, nothing written |
| `managed` | Delete, or a skill bundled-file write | 409 `managed_by_extension`, nothing written |
| `managed` | Operator settings only, or a locked field set to its current value | Saved. The unchanged locked fields are not written, so the stored content keeps its hash |
| `replaced`, renamed, or no extension | Any | As before the lock |

Lock-only fields (`LOCK_ONLY_FIELDS` in `gates.ts`) are extension content for the lock but stay out of `PACKAGE_FIELDS`, so the stored hashes keep matching: schedule `scheduleType`; skill `type`, `ownerAgentId`; script `executor`; page `themeTokens`, `needsCredentials`, `designVersion`. A schedule's `taskType`, `requires` and `requiredParams` and a workflow's `requires` and `requiredParams` are in `PACKAGE_FIELDS`. A schedule's `tags` are a setting and stay editable. The lock refuses a user's write of `requires` or `requiredParams` on a managed asset with 409. A user value there exists only on a row written before the lock, or on a detached asset.
The lock applies to every caller, the operator and Leads included. RBAC still runs first, so a refused caller gets its 403 before the 409.
The HTTP body is `{ error, code: "managed_by_extension", kind, id, extensionId, extensionName, fields }` (`fields` is empty for a delete). MCP tools return the same message with `reason: "managed_by_extension"` and `detachTool: "extension-asset-detach"`. The script tools, which forward to HTTP, map the 409 to the same data.
The message names the detach action. Absent, null, `""` and `{}` count as one value, so the full dashboard edit-dialog body (which restates every field) saves a cron change.
The extension's own install and upgrade write through `reconcileAssets`, not the resource operations, so the lock never blocks them.

Detach takes one asset out of its extension: `POST /api/assets/{kind}/{id}/detach`, or the `extension-asset-detach` tool with `{ kind, id }`.
It sets the tracking row to `replaced`. It deletes and copies nothing. A second call returns `detached: false` and changes nothing.
It needs `extension.asset.detach` (the `extension-owner-or-elevated` rule): the agent that installed the extension, a Lead, the operator or a user. With RBAC on, only a role that grants all (admin) holds the verb. The check runs before the asset lookup: for an asset that is missing or that no extension owns, only an elevated caller gets the 404.
A detach while the extension is disabled leaves the asset off: enable skips a replaced asset. Turn it on yourself.
Each detach writes a permission-audit row, the actor on the tracking row, and an `asset.detach` run (`subject: <kind>:<name>`) in the extension's run log.
A schedule or workflow that leaves management runs as whoever took it over, never with the operator key because it has no creator. A principal-mode installation writes both with no creator, and a creator-less scheduled script or agentless workflow run gets the operator key.
So `takeOverAsset` (`assets.ts`) gives the asset the acting agent as its creator, in the transaction that ends the management: a detach (`asset-detach.ts`), an upgrade that marks it `replaced`, and an uninstall or upgrade that keeps a changed asset.
A person or the operator key leaves it creator-less, the same as an asset that a person makes in the dashboard. An asset that has a creator (a legacy `ext:<name>` agent) keeps it. A `replaced` row that an uninstall drops keeps the creator its detach or upgrade gave it.
The boot hash conversion has no actor: a row that it marks `replaced` stays creator-less.

Read responses of schedules, workflows, scripts, skills and pages (list and detail), and the update responses of schedules (`PUT`, `PATCH`), workflows (`PUT`, `PATCH`, node `PATCH`) and skills (`PUT`), carry `managedBy: { extensionId, extensionName, state }` when an extension tracks the asset under its live name. `state` is `replaced` after a detach. It is absent otherwise.

A file import (`src/be/import/seeders.ts`) never writes a `managed` asset, under `overwrite` and on replay. It logs `[import:<source>] conflict <kind> <key>: extension "<name>" manages the <kind> "<asset>", so the import skips it.` Detach the asset to let the import write it.

#### Agent profiles

An agent profile is a reusable starting point for a new worker. It has no runtime identity.
Installing, enabling, upgrading, disabling or uninstalling an extension never creates, changes or deletes an agent, reserves no slot and runs no setup script.

- The manifest names each profile (`assets.agentProfiles[].name`, with the `<extension name>-` prefix). The profile is stored under that name. The template config's `name` stays as `sourceTemplateName`.
- `packages/extensions/src/agent-profiles.ts` reads `config.json` and only the files its `files` map declares (`claudeMd`, `soulMd`, `identityMd`, `toolsMd`, `heartbeatMd`, `setupScript`). An omitted or null key is an empty field. A missing declared file, an undeclared file in the directory, a path outside it, an unknown config key, `isLead: true` and the roles `lead` and `extension` fail validation. File text is stored as inert text (at most 256 KiB per file).
- Validation also refuses a file that every worker created from the profile would refuse: `soulMd` and `identityMd` above 10,000 characters, `claudeMd` and `toolsMd` above 20,000 (the identity budgets of `src/utils/identity-field-budget.ts`), and a `heartbeatMd` item under `## Tracked Items` with no `DELETE <MM-DD>` date and no 📌 pin. The package mirrors these rules and the renderer, and `src/tests/extensions-agent-profiles.test.ts` keeps them equal. The budgets apply to the text rendered for the longest worker: the profile's role, description and capabilities, a 36-character ID, maxTasks 100, and 100 characters for each `{{agent.name}}`. Agent names have no length limit, so a worker name longer than 100 characters can still push a file past its budget at creation (400, nothing is created). The heartbeat rule applies to the text before and after that rendering.
- Storage (migration `465_extension_agent_profiles.sql`): table `agent_profiles` (unique swarm name, JSON `payload`, `revision`), the `agent-profile` kind in `extension_assets`, and `agents.sourceAgentProfileId` and `sourceAgentProfileRevision`.
- The installer is the only writer. A profile keeps its ID across updates. Its `revision` grows by one only when its content changes. A staged version changes nothing until it is activated. A name that another profile already holds is a collision: the install fails and writes nothing.
- A profile has no enabled flag and no operator setting (`enabledBefore` stays null). It is available while its extension is enabled. A disabled extension makes it unavailable for new workers.
- A profile never leaves its extension (`neverUserChanged` in `assets.ts`). An upgrade overwrites a profile that differs from the extension (a direct database write), and recreates one that was renamed. The asset hash conversion keeps it `managed`. Uninstall, and a new version that drops it, delete it, changed or not. Workers created from it keep their copy and their source fields.
- No route edits a profile in this release, so the installer is its only writer. The managed lock (`LOCK_ONLY_FIELDS` and `AssetRow` in `gates.ts` know the kind) applies when an edit route arrives: a profile has no operator field, so all of its fields are locked.
- Detach refuses a profile (400 from the route and the `extension-asset-detach` tool). A detached profile would have no owner, would stay available while its extension is disabled, and no route could delete it.

#### Apps

An extension can ship Swarm Apps. The app lives in `apps` and its rows in the KV store, as for any app.

- Each `assets.apps[].file` holds the format of `GET /api/apps/{id}/export`: `{ format: "swarm-app-bundle/v1", app: { id, name, description?, definition }, rows, scripts }`. An exported app goes into an extension unchanged when it has no rows. `rows` must be `{}`: an extension ships no user data. The export's app ID is ignored: install gives the app a new ID.
- `app.name` starts with `<extension name>-`, and app names do not repeat in an extension. The swarm does not keep app names unique. An upgrade and a removal find a tracked app by its ID while it keeps the name, so a user's app that takes the same name does not hide it. Only an untracked name (a first install) uses the oldest app with the name: an app with the name that the extension does not track is a collision, as for every kind, and the install writes nothing.
- A script action or a sync source names a script by an export script ID (`scripts[].id`). Each `scripts[]` entry names a script of `assets.scripts` by its `name`. Its `source` is ignored: the extension ships the source in `assets.scripts`. Preflight refuses an export script that the extension does not ship and a reference to an ID that `scripts` does not list. Install and upgrade bind each reference to the script that this extension tracks under that name, never to another script with the same name. The script must be `managed`: a detached extension script fails the install or upgrade that writes the app, and the app stays as it was.
- Preflight checks the export shape, the name, the rows and the script references. The full `app-upsert` validation (pages, elements, script ownership) needs the installed script IDs, so it runs in the install transaction. A refusal rolls back the whole install and answers 400 `extension_validation_failed` with the issues.
- An upgrade writes the new definition through `migrateAppSchema` with no migration directive, the same as `app-upsert` without `migration`. Rows stay. A change that would drop row data (a removed column that holds values, a removed model that holds rows, a type change without a directive) fails the whole upgrade, and nothing changes. A changed app is always written: the lock (below) leaves no user edit to keep. The hash of an app sorts keys, so it matches an app read back from PostgreSQL, whose `jsonb` reorders keys. An upgrade also compares the key order of each app with the extension version that wrote it, so a reorder-only version (pages, columns) is an update. PostgreSQL keeps no key order for any app, so there the sidebar shows the `jsonb` order.
- Lock order: an app definition write takes the app's definition lock and model locks before any database transaction. So install, activation and uninstall take the locks of the extension's managed apps (`withTrackedAppLocks` in `assets.ts`) before they open their transaction. An extension that manages no app takes no lock. The set of apps is read before the locks, so the transaction reads it again first and answers 409 (retry, nothing changed) when another install, upgrade or uninstall changed it in between. A detach of an app takes its definition lock too, and the removal locks the app row (`FOR UPDATE` on PostgreSQL), so a user config saved meanwhile waits for it.
- Uninstall, and a version that drops an app, delete only an app that holds no user data: no entry in its row namespace (rows, index entries, sync state), no saved user config of any person and no favorite. Any other app is released: its tracking row goes, the app and its user data stay, and the result lists it under `detached`. A released app is the user's. Its script action can point at an extension script that the same uninstall deleted.
- The managed lock (`src/be/resources/apps.ts`): while an extension manages the app, every definition write is refused with 409 `managed_by_extension`. That covers HTTP `PUT`, `PATCH`, `POST /rollback` and `DELETE /api/apps/{id}`, and the `app-upsert` (with `appId`), `app-patch`, `app-patch-node` and `app-rollback` tools. A dry run passes. Import always creates a new app. Rows, per-user config, sync, action runs and favorites are user data: the lock and the upgrades never touch them. `OPERATOR_FIELDS.app` is empty: an app has no enabled flag and no setting.
- Detach (`POST /api/assets/app/{id}/detach`) gives the app to the user: it edits freely, and upgrades skip it. `GET /api/apps/{id}` carries `managedBy`, and the app page shows the managed notice with Detach.
- Script runs in principal mode: a script action or a sync source of an app that a principal-mode installation manages (row `managed`) runs a script that the same installation manages as the extension. The check is `appScriptBinding` in `src/extensions/managed-run.ts`, which uses `ownScriptBinding`: the installation is enabled, and the script is pristine extension content at the hash that the caller read. This covers a script that a legacy installation created before it moved to principal mode. The run goes through `runAppScriptAsExtension` (`src/apps/extension-script.ts`) to `runScriptAsExtensionWithRunCredential`, as a scheduled script does: the extension's grants, an extension credential, no agent, no agent-fs, no egress secrets, credential bindings or connections (except for an installation that moved from legacy mode, see "Script credentials after the move"), and `fsMode: none`. The script gets the same input as before: for an action, the action's `args`, the caller's `input`, `app.id` and `caller` (kind, ID, name, page). For a sync pass, the source's `args`, `app.id`, `model` and `source`. The action's run row (`script_runs`, the wait handle of `app-action-status`) records `extension:<id>@<version>` as its `agentId`. A sync pass that runs as the extension writes a `script_runs` row with that actor too, which a sync as an agent does not.
- Who may start it does not change: the action and the sync check `app.use` on the app, as for every app. Taras decided on 2026-12-21 to keep this gate: anyone who may use the app may run its actions, and the script then acts with the extension's grants. The extension's grants bound what the script can do in the swarm, not the caller's rights. An installation that moved from legacy mode also uses the script credentials of its `ext:` agent, and no grant bounds those. The runtime access card of the extension page warns the administrator who grants. An extension cannot call an app action or a sync: no grantable operation opens them.
- An action script that runs as the extension writes or reads rows of its own managed apps only when the extension holds the matching app data grants (see "Runtime grants"). Without those grants it returns its result to the caller, and a sync pass writes the rows that its script returns.
- App runs do not count toward the 60 per minute budget of `script-run` (`EXTENSION_SCRIPT_RUNS_PER_MINUTE`). The run slots below bound them.
- Every other combination keeps its result. An app that no extension manages (a person's app, an imported copy, a detached extension app) or an app of another installation that names the script answers 400 `extension_script_not_runnable` before any run row or run identity: the action, and a sync of that one source (`POST /api/apps/{id}/sync`, a sync action, `app-sync`, scheduled syncs too). A sync of more sources runs the others, and the pass of that source fails with an error that starts with the code. A disabled installation and a changed script get the same refusal, with the reason. A legacy installation runs both through its `ext:` agent, the owner of its scripts, never as the Lead. A script that no principal-mode installation manages runs as before.
- An extension holds no script connection of its own, and `script-connections` is on the deny-list. The scripts of an installation that moved from legacy mode still reach the HTTP connections of its `ext:` agent through `ctx.api`, but a sync source cannot name one. So a principal-mode install refuses a sync source with a `connection` (400 `extension_validation_failed`). A pass of such a source that runs as the extension (an app from before this check) fails before the script starts.
- A managed app whose script a user detached (`replaced`) runs it as the user's script, as on main. A sync runs it as its owner (`resolveSyncRunAs`): a script that a legacy installation created runs as its `ext:` agent, and a script with no creator (every principal-mode script) runs as the Lead, with the Lead's credentials and connections. An action runs a script that a legacy installation created as its `ext:` agent, and answers 400 for a script with no creator (no owning agent). Taras decided on 2026-12-21 to keep this and accepts the risk. An administrator who wants to avoid it detaches the app too and then removes the sync source or names another script: a managed app's definition is locked, and a detached app that still names the script syncs as before.
- Storage: migration `466_extension_apps.sql` adds the `app` kind to `extension_assets`.

Read profiles with `GET /api/agent-profiles` (no file text) and `GET /api/agent-profiles/{id}` (the exact defaults and file text of the current revision). Both need `agent_profile.read`: the operator key, a person and a Lead without RBAC. With RBAC, the Agents & runtime area at the view level grants it, and the built-in viewer and requester roles do not. A page session gets 403 on both reads, whoever views the page: page code acts as the agent that owns the page.

Create a worker from a profile with `POST /api/runtime-pools/{id}/agents` (or the `runtime-pool-create-agent` tool) and `agentProfile: { id, revision, includeSetupScript? }`:

- The caller needs `runtime_pool.bind` and `agent_profile.read`. Not with `templateId` or `isLead: true` (400). A page session gets 403 before any profile read: page code acts as the agent that owns the page, not as its viewer.
- In the create transaction the API checks the profile again: 404 for an unknown profile, 409 when `revision` is no longer the current revision or the extension is disabled, 422 when the stored content is not a valid profile (the preview answers 422 too).
- The worker copies the role, description, capabilities and maxTasks (an explicit `maxTasks` wins), and the instruction files rendered for it (`{{agent.name}}` and the other agent fields, as the runner renders a template). The copy is recorded in the worker's context history (change source `api`, reason `Created from agent profile <id> revision <n>`).
- The setup script is copied only with `includeSetupScript: true`, which needs the same right as writing a setup script: the operator key, a Lead, or a person (with RBAC, one with `agent.setup-script.write`). Any other caller gets 403, before the profile is read. Only a later worker boot runs it.
- A custom role with `runtime_pool.bind` and `agent_profile.read` can create a worker that carries the instruction text of a profile that an administrator installed. It cannot choose or change that text.
- `sourceAgentProfileId` and `sourceAgentProfileRevision` record the copied revision. Later extension updates, a disable or the uninstall never change the worker.
- A worker created from a profile never gets a `TEMPLATE_ID`: the supervisor and `GET /api/config/resolved` withhold it, so a template cannot fill the fields the copy left empty. Other agents keep it.
- An agent-scope `TEMPLATE_ID` that someone sets later on such a worker is ignored too. The config row is stored, but the worker never gets it.
- A pending file import with instructions for the same agent name refuses the creation (409): pick another name or create the worker without a profile.

#### Pages

An extension can ship pages: HTML documents and SVG images. An installed page is a normal row of `pages`, written by `src/be/resources/pages.ts`.

- `name` is the slug. It starts with `<extension name>-`. The file extension sets the content type: `.html` or `.svg`. A JSON page is refused: it runs `swarm.call` actions with the key of its viewer. Ship an app for an interface with data and actions.
- Install creates the page with `authMode: authed`, so only a signed-in viewer opens it. The manifest cannot set another mode. An operator can change `authMode`, the password and `key` with `PUT /api/pages/{id}`, and upgrades keep them.
- The owner (`agentId`) is `extension:name:<extension name>`, also for a legacy installation. No agent can have this ID (`claimsExtensionActor`), so a session of the page acts as no agent (`src/http/auth.ts`).
- Page code runs in the browser, and the page proxy (`/@swarm/api/*`) would send its calls with the rights of the viewer. So the proxy limits an extension page to its own record and its own key-value store, for every viewer (`src/http/page-proxy.ts`). Every other call gets 403. The limit covers a page that an extension manages, and a page that the extension still owns after a release. It ends only when an agent detaches the page: that agent becomes the owner (`takeOverPage`), unless it already has a page with the slug. This also works after a person detached the page. No agent can take over a released page. An upgrade or an uninstall that releases a page never changes the owner, whoever runs it: a package could else lift its own limit with one stored value and a version without the page. It is a guardrail, not a security boundary: all pages share the origin of the API, and the page code names the page that a call is for (`X-Swarm-Page-Id`). Code that knows the ID of another page can use a session that its viewer has for that page.
- For data and actions, show the page in an app of the same extension: a `PageFrame` with the literal `pageId: "page:<name>"`. Preflight refuses a name that `assets.pages` does not list. Install binds it to the ID of the installed page, so pages are written before apps. A detached page still binds. The page then uses `window.appContext`.
- A page whose slug any other page already uses is a collision, as for every kind: `/pages/<slug>` could not tell the two apart. The install writes nothing. The slug of a page cannot change, so the error names the page to delete.
- One exception: a page that an extension released and nobody edited is taken back by a version of an extension with the same name that ships the same content (`readoptReleasedPage`). So a rollback and a reinstall keep its stored values. An edited page, or other content, is a collision.
- An upgrade writes the new content to the same page ID and stores the old content as a page version. The key-value store stays.
- Uninstall, and a version that drops a page, delete only an unchanged page that holds no user data: no live entry in its key-value store (`task:page:<id>`) and no favorite. Any other page is released: it stays, and the result lists it under `detached`. An uninstall can keep an app that holds rows and delete the unused page that it shows. The app then shows a missing page.
- The managed lock covers `PUT` and `DELETE /api/pages/{id}`, and the `create_page` and `delete-page` tools. Views, favorites and the key-value store stay open.
- A page has no enabled flag. It stays visible while its extension is disabled.
- In-page feedback goes to the Lead as before from the dashboard. A page opened on its own (`/p/<id>`) cannot send it: the proxy limit refuses the call.

#### Hash conversion at boot

Releases before migration 461 hashed every schedule and workflow field, operator settings included.
At boot, before seeders and extension loading, `src/be/extensions/asset-hash-upgrade.ts` converts each tracked asset once:

- Its live content still has the stored hash: `managed`, with the extension-content hash.
- The stored hash belongs to a stored version of the extension (active, older, or newer before a rollback), and only settings differ from that version: `managed`. The same proof lets an upgrade accept an old-format row the conversion did not see.
- Otherwise a user edited extension content: `replaced`. The asset keeps its content and id.

A row whose id no longer holds its name stays as it was. The conversion covers every installation, enabled or not.
The `extension-asset-hash-v2` maintenance marker (`seed_state`, kind `maintenance`) commits with the rows in one transaction, so a later boot skips the conversion.
A failed conversion does not stop startup. It logs `[extensions] Asset hash upgrade failed` and changes no row and no marker. Upgrades still read the old format, and the next boot tries again.
The log names each replaced asset: `[extensions] Asset hash upgrade: extension=<name> kind=<kind> name=<name> state=replaced`.
An upgrade still reads a row in the old hash format, for example one an older image wrote after the conversion.

Assets record no agent in principal mode. A legacy installation records its `ext:<name>` agent in `createdByAgentId` (and `ownerAgentId` for skills), as before. A schedule or workflow that leaves management gets the agent that took it over (see Managed lock and detach).

Scripts are global. Scripts have no enabled state.
They are live and callable from install, and `script-run` does not check extension state. A direct call runs as its caller.
A schedule has one of three targets. In principal mode each fire acts as the extension, never as the installer, the Lead or the operator key (`src/extensions/managed-run.ts`). The schedule must be pristine extension content of that installation and the installation enabled, else the fire fails with an error that names the reason. A legacy installation (only versions from before migration 463, which declare script targets only) acts as its `ext:<name>` agent, as before.

- `script`: runs the script as the extension, with its runtime grants and no agent. It gets credentials and connections only when the installation moved from legacy mode ("Script credentials after the move"). The script must be pristine too.
- `workflow`: starts a run of the extension's own workflow, which pins the extension and its active version (below). No triggering agent and no requesting user. When the workflow is not one that the same installation manages (an upgrade left it to the user after an edit), the fire fails and starts no run.
- `task` (`targetType: agent-task`): creates the task as the extension, under the rules of `send-task` (see "What a grant covers"): `extensionActorId` is its creator, its text starts with the sender line, it has no requesting user (the installer is recorded on the schedule, not on its tasks), and it never becomes memory. Sibling awareness sees only the tasks that the extension created: another task under the schedule's key (a person's question, a delegation or a Lead follow-up of an earlier fire) never becomes the parent, which would give its session and Slack thread, and never appears in the task text, which the extension can read. The other extensions' `pre.task.create` hooks judge it with the origin `extension:<name>`. The extension's own hooks skip it, and so do its post events. A worker then runs the task as itself, with the operator's choice of `targetAgentId`, `model`, `modelTier`, `profile`, `modelGroup`, `tags`, `priority` and `key`. The extension's `taskType` must be a plain type of `EXTENSION_TASK_TYPES` (`@desplega/extensions/schemas`: `audit`, `check`, `cleanup`, `digest`, `maintenance`, `reminder`, `report`, `summary`, `triage`). It is an allowlist because the types with a meaning live in many places (continuation types of the runner, review prompts, memory filters, follow-up relays, `lead-session`). Install and activation refuse another type before anything changes (400 `extension_validation_failed`), so the active version keeps running. A fire fails when a version stored before this check still holds one. No runtime grant is needed and the fire does not count toward the creating-call limit: the extension's code does not run, and the operator sets the timing. Nothing else bounds the rate of these fires (no limit on the number of extension schedules, no minimum `intervalMs`): each extension schedule installs disabled, and the operator turns on each one. A schedule row that a legacy installation wrote keeps its `ext:` agent in `createdByAgentId`: its tasks still have the extension as creator.

An asset that declares `placeholders` or `requires` is created with `enabledBefore` NULL, so extension enable leaves it off. The operator sets the `params` and turns it on. An upgrade that adds `placeholders` or `requires` to an existing asset turns it off and sets `enabledBefore` to NULL too. The runtime setup check (`src/be/automation-preflight.ts`) still blocks a run while a value or an integration is missing.

Workflows are created with `enabled: false` (`createWorkflow` takes an optional `enabled`).
In principal mode a run pins the extension and its active version (`workflow_runs.principal` is `{"ok":"extension",...}`, which an older reader refuses). Each `swarm-script` node runs a pristine global extension script as the extension, at the version that the check verified: a node with another scope, or with a `pinHash` of an older version, fails. A disable, another version or lost ownership fails the node. A `sub-workflow` node fails.
Each `agent-task` node creates its task as the extension, whoever started the run, under the rules of `send-task`: `extensionActorId` is the creator, the text starts with the sender line, it has no requester (not the person who started the run), and it never becomes memory. The node config is interpolated from trigger data, so its fields pass `EXTENSION_SEND_TASK_FIELDS` after interpolation: `template`, `agentId`, `routingReason`, `routingNote`, `tags`, `priority`, `dir`, `vcsRepo`, `model`, `modelTier`, `allowCustomModel`, `effort`, `profile`, `modelGroup`, `outputSchema`, and `parentTaskId` when it names a task that the extension created. `requestedByUserId`, `followUpConfig` and `offerMode: true` fail the step, and so do a foreign parent and an empty text: the step names the field or the task, and no task is created. The node schema has no `taskType` or `metadata`. The workflow's operator settings `key`, `dir` and `vcsRepo` still apply. Each node counts toward the creating-call limit of `send-task`, because a run can loop. The check is `workflowTaskExtension` (`src/extensions/managed-run.ts`): a disable, another version, an edit or lost ownership since the run started fails the node. A row or task event trigger never delivers to it: the extension holds no read grant for rows or tasks.

An inline `script` node runs code from the definition as a process of the API, as the server's OS user. It has no extension identity, no grants and no run slot. So a version that runs as the extension cannot have one: as a node, as a `foreach` body or as a validation executor (`inlineScriptNodeIds` in `src/workflows/extension-inline-script.ts`). Install, upgrade and `activate-version` refuse it with 400 `extension_validation_failed`, and the diagnostic names the nodes (`preflightAssets`). Move the code to an extension script and run it from a `swarm-script` node. Such a version is every version of a principal installation, and a `principal` version of a legacy installation. An extension installed before this check keeps its workflow, but a run that acts as the extension fails the node before it starts a process (`executors/script.ts`). A legacy installation that activates or reinstalls a `legacy` version, a detached workflow and a person's workflow run the node as before. Install and activation check the mode again inside their transaction, from the rows they write, so a concurrent install or activation cannot slip such a node in. A stored run principal that cannot be read counts as the extension. A required validator whose result no retry can change (`retryable: false`, for example this refusal) halts its step and never reruns it (`runStepValidation` in `src/workflows/validation.ts`), so the side effects of the step run once. The step error then reads `Validation failed (mustPass): <the validator's error>`.

Extension code runs only as its extension. The extension's own hook can run such a script with `script-run` (see "What a grant covers"), and an app that the same installation manages runs it from a script action or a sync source (see Apps). A run of a script that a principal-mode installation manages (asset row `managed`) is refused from every other place: a schedule or workflow that a person made, one that an upgrade detached after a user edit, the heartbeat and follow-up gates, the syncs and actions of an app that the installation does not manage (`appScriptBinding`), task card actions, and script endpoints (`/api/x/script/{id}`). The check is `principalScriptRefusal` in `src/extensions/principal.ts`, before the script starts, so it never runs with an agent, the Lead or the operator key. The error names the script and the extension: detach the script too, or use another script. A detached (`replaced`) script is the user's and runs as before. A direct `script-run`, `POST /api/scripts/run` or `launch-script-run` runs as its caller.

Caller data runs with the extension's grants. A workflow's `params` and `input`, the trigger data of a manual, webhook or event trigger, and the `input` of an app action come from the caller, and the extension script reads them while it acts as the extension. The action's result goes back to the caller. A caller who can trigger the workflow or use the app (`app.use`) can steer what the script does with those grants, and read what it returns. Grant only what the extension needs, and treat each grant as available to anyone who can trigger its workflows or use its apps.
A disabled workflow ignores its triggers, and a manual trigger returns 400 `Workflow is disabled`.
A `swarm-script` node can call the extension's own scripts, because reconcile writes scripts first in the same transaction.

Skills are created with `scope: "global"`, `type: "personal"`, no `ownerAgentId` in principal mode, `systemDefault: false`, and `isEnabled: false` (`SkillInsert` takes an optional `isEnabled`).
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
| Enable | No change | First enable turns them on. Later enables restore the state recorded at disable, so an asset a user turned off stays off. A replaced or renamed asset is skipped. |
| Disable | No change; still callable | Turned off. The live state is recorded first. A replaced or renamed asset is skipped. |
| Upgrade | Pristine scripts update. A replaced one stays and reports as `skipped`, and so does an edited one (it becomes `replaced`). | Same rule. Operator settings merge per field. A renamed asset becomes `replaced`. A new asset turns on at the next enable. |
| Upgrade, asset dropped from the manifest | Deleted if unchanged in every field, detached otherwise | Same rule. An operator setting keeps the asset. |
| Uninstall (disabled only) | Deleted if unchanged in every field, detached otherwise | Same rule. An operator setting keeps the asset. |

An upgrade is `activate-version` or an install that activates the new version.
It applies the seed runner's three-way rule (`src/be/seed/runner.ts`).
Detach keeps the live asset and drops its `extension_assets` row.
Writes run in dependency order: scripts, workflows, schedules (a schedule can target a workflow of the extension), skills, agent profiles.
Removal runs in reverse: agent profiles, skills, schedules, workflows, scripts.
`DELETE /api/extensions/{id}` returns `{ deleted: true, assets: { deleted, detached } }`.

### Inline install

`EXTENSION_ALLOW_INLINE_INSTALL` (default `false`, Security group in the dashboard, read per request) lets `POST /api/extensions/install` take `{ manifest, files, priority?, config? }` instead of `{ template }`.
The two forms are mutually exclusive; `manifest` and `files` must both be present.
The `extension-install` MCP tool exposes the same fields.

- The flag is checked first, while the body is parsed, so a disabled install answers 400 `inline_install_disabled` before any manifest validation.
- With the flag on, the `extension.install.inline` verb (legacy rule `lead-or-operator-or-user`) gates the call. A worker gets 403. `extension.write` still applies on top, with the same owner rules as a catalog install.
- After that the path is the catalog path: `validateBundle`, then `installExtensionWithAssets`. The manifest and files come from the request instead of `catalog.generated.json`. A new extension lands disabled; a reinstall of an enabled extension by a lead that may activate, an operator or a dashboard user activates, as for a catalog install, unless it waits for a grant.
- The key is a normal `swarm_config` key, so a lead can set it. Setting `EXTENSION_ALLOW_LEAD_ACTIVATION=false` keeps enable operator-only.

### Install from the registry

`EXTENSION_REGISTRY_URL` names the remote registry (default `https://registry.agent-swarm.dev`, read per request). An empty value turns it off. The contract is `packages/extensions/src/registry.ts`, the client is `src/extensions/registry-client.ts`. v1 sends no token.

- Only an admin user can change the key through config (`HUMAN_ONLY_CONFIG_KEYS`): it is the only proof of where the code comes from.
- Each request passes `createSsrfGuardedFetch` with `publicEndpointSsrfOptions`, ends after 10 s, reads at most 5 MB and 50,000 JSON values, and must match the contract schema. The value limit comes before the schema check: that check builds several error objects for each invalid value and blocks the event loop. The API asks the registry only while it answers one of the routes below, never at boot. A private or `http://` registry needs `ALLOW_PRIVATE_NETWORK_URLS=true`, or `NODE_ENV=development` or `test`.
- `GET /api/extensions/registry` (`q`, `category`, `limit`, passed to the registry) returns `{ status, message, extensions }`. A registry that is down or off is a 200 with `status: "unavailable"` or `"disabled"` and no extensions. Each item has the catalog's `listing` shape, `installed`, and `updateAvailable` (installed from the registry with an older version). An extension with the name of a catalog or built-in extension is left out. The built-in catalog is not part of this list or its search.
- `GET /api/extensions/registry/{name}` adds `manifest`, `readme`, `versions` and `setup` (see "Setup"), without the files. It answers 404 for an unknown extension and 503 when the registry is down or off.
- `POST /api/extensions/install` takes `registry: { name, version, contentHash }`. `contentHash` is `listing.contentHash`, the content that the admin saw.
- `GET /api/extensions/registry/{name}/versions/{version}?contentHash=` returns the `manifest` and `files` of one version, for the item previews on the Marketplace page before an install. It passes the same checks as an install (hash, reserved name, limits) and has the access of the detail route. The files are untrusted text: the page shows them and never runs them.

| Refusal | Answer |
|---|---|
| Any agent (a lead too, also through the `extension-install` tool or a script), a page session, or the operator key with RBAC on and no picked admin | 403 `registry_install_requires_admin`, with the link `<APP_URL>/marketplace/<name>` for an admin |
| A user without the admin role | 403 from RBAC admission, before the route reads the body, so without the link |
| The name of a catalog or built-in extension | 409 `registry_name_reserved` |
| The content has another hash than `contentHash`, or than the hash that the registry declares | 409 `registry_content_mismatch` |
| An extension of that name from another source is installed, or the reverse | 409, uninstall it first |
| Unknown extension or version | 404 `registry_extension_not_found` |
| Registry down, off, or with an answer that breaks the contract | 503 `registry_unavailable` or `registry_disabled` |

Admin means the `extension.grant` rule: with RBAC on, an admin user. With RBAC off, a dashboard user or the operator key without `X-Agent-ID`. The person who asked an agent for the install is not consent. After these checks the path is the catalog path, and the admin's install grants the operations that the code uses.

### Extensions installed inline

Extensions installed inline before the catalog keep loading, enabling, disabling, and uninstalling.
They have no asset rows.
They can receive new inline versions while inline install is on.
Installing a catalog template with the same name appends a version to the existing extension.

### Load and reload

A principal-mode installation has no agent and gets no Lead rights.
For a legacy installation only, enable ensures the `ext:<name>` system agent exists.
That agent row keeps `isLead: false`, so lead selection never picks it.
On load the dispatcher registers a legacy agent in `src/rbac/elevated-agents.ts`, and the legacy policy treats it as a lead for tool calls (Slack posting, task creation, and other lead-only verbs). Dispose revokes it.
The system agent stays offline and has a zero task limit.
The loader writes the active snapshot to a process-specific temporary directory.
It creates runtime shims and imports the TypeScript module in process.
It validates `configJson` against the optional exported Zod schema.
It then registers the module's handlers.
Enable turns the schedules, workflows, and skills on only after the hooks load, so a load error leaves them off.
An extension without hooks has nothing to load: enable registers no handlers and turns its assets on.
Its `configJson` is stored, but nothing reads it.
Enable always removes the handlers of the version that was loaded before, so an upgrade to a version without hooks leaves none.

Enable and disable update the local registry immediately.
An operator install reloads an enabled extension immediately.
An authorized lead/operator/dashboard-user PATCH reloads an enabled extension immediately.
Version activation reloads the extension when it is enabled.
A 30-second poll detects database changes from another API process.
This poll does not provide coordinated multi-replica execution.

Disable turns off the schedules, workflows, and skills, removes all registered handlers, and marks a legacy system agent offline.
Uninstall requires a disabled extension. It deletes its stored history, deletes pristine assets, and detaches edited ones.

```mermaid
flowchart TD
    A[Install catalog template] --> B[Validate manifest paths imports types and assets]
    B --> C[Store ext:name agent extension version and assets]
    C --> D{Lead or operator enables it?}
    D -- No --> E[Keep hooks and assets off]
    D -- Yes --> G[Load active snapshot]
    G --> H[Register handlers]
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

The run log also shows denied operations, even when the hook catches the error or ignores `success: false`.
`buildCtx` reports each denied `ctx.swarm` or `ctx.state` call to the dispatcher (`src/extensions/ctx.ts`).
After the handler settles, the dispatcher writes one extra `error` row that names the denied operations, never arguments or values.
This is a record only: the run keeps its own result and row, a block or modification applies as before, a thrown error keeps its own text, and no failure is counted.
A denial starts to fail the run and count toward auto-disable when extensions run under their own identity (PR 6a).
The ctx treats these signals as a denial:

- a `ctx.swarm` result with HTTP status 401 or 403, or a `SwarmToolError` with code `permission` or `not_exposed`;
- a tool refusal with `code: "forbidden"`: the KV auth checks (`kv-get`, `kv-list`, `kv-set`, `kv-incr`, `kv-delete`) and `task-action-run` and `app-action-run`, which refuse every extension, set it;
- a 401 or 403 from the in-process bridge.

A tool refusal without such a marker stays an ordinary failed result.

The run log keeps the newest 500 records per extension.
The boot path and reload poll prune older records.
All emitted error text passes through `scrubSecrets`.

## Handler context and identity

`buildCtx` provides six fields:

- `swarm` provides the script SDK through loopback HTTP.
- `state` provides namespaced KV operations under `ext:<name>:`, in the namespace `extension:<id>` (principal mode) or the `ext:` agent's namespace (legacy).
- `config` contains validated operator configuration.
- `log` emits scrubbed messages.
- `signal` aborts when the handler reaches its time limit. Registration removal surfaces as a thrown `ExtensionAbortedError` on the next `ctx` call.
- `event` identifies the event, extension version, and dispatch time.

### Identity modes

`extensions.identityMode` (migration 463) decides how an installation acts at run time.

- `principal`: the installation acts as itself, `{ kind: "extension", extensionId, version }` in `src/rbac/types.ts`, with the runtime grants of its active version. A new install starts here.
- `legacy`: the installation acts through its `ext:<name>` agent with Lead equivalence, as before migration 463. Rows that existed then keep it until a later release converts them.

Each stored version has the same marker (`extension_versions.identityMode`): `legacy` for a version stored before migration 463, `principal` for every later one. `GET /api/extensions/{id}/versions` returns it.

A task that a principal-mode extension creates (its `send-task` calls, its agent-task schedules, the `agent-task` nodes of its workflows) has no requester, also when a person starts the workflow run. Two effects follow:

- `requester-owns-task` no longer lets that person read, cancel or steer the task. The person who started the run still reads a task that a node of the run created through the MCP tool `get-task-details` only (`task.read.own`, the `requester-or-run-starter` rule): it is the only caller that sets `runStarterUserId`, from `workflow_runs.createdBy`. Cancel, steer and the other `.own` verbs stay with the requester rule. `GET /api/tasks/{id}` and the dashboard decide by session, not by this rule: a session whose root has no requester counts as everyone's (`sessionAccessForRoot`), so they show the task to every user, the starter included. The trigger text of a person's run is therefore visible to all users there, as for other sessions with no requester.
- The runner session of the task carries no user ID, so the person's per-user connections and credentials do not apply. The extension never borrows the rights of the person who started the run.

A legacy installation moves to principal mode when a `principal` version becomes active: an upgrade with `activate-version`, or an install that activates. It never moves back. The repository changes the mode in the transaction that changes `activeVersion` (`setActiveVersion` in `packages/storage/src/repositories/extensions.ts`). A rollback of a legacy installation to another `legacy` version keeps it legacy. A rollback of a principal installation to a `legacy` version keeps it principal, so that version runs with its own grants.

The move carries the state. A legacy installation keeps its state in its agent's namespace (`task:agent:<agentId>`, from `extensions.agentId`). In the same transaction, `carryLegacyState` in `src/extensions/lifecycle.ts` copies every live entry of that namespace into `extension:<id>` (`copyNamespace` in `packages/storage/src/repositories/kv.ts`), with its expiry. A key that already exists in `extension:<id>` keeps its value, so a retry copies nothing twice. The old namespace and the `ext:<name>` agent stay for a later step, which retires the agent.

Script credentials after the move. The scripts of a legacy installation ran as its `ext:<name>` agent, so they could use credentials. An installation that moved to principal mode keeps that access in every script run (schedule, workflow node, `script-run` from a hook, app action, app sync, setup script). `extensionScriptCredentials` in `src/be/scripts/run-credential.ts` resolves it, in the scope of that agent (global and agent rows), never of the installer, the Lead or a person. `extensions.agentId` marks such an installation: only the enable of a legacy installation writes it, and it stays after the move. A new installation has none, so its scripts get no credentials.

| In a script | Moved from legacy mode | New installation |
|---|---|---|
| Credential binding placeholder in `fetch` (`[REDACTED:<KEY>]`), OAuth bindings too | Yes | No: the header is dropped |
| `ctx.swarm.config.get("<KEY>")` | Yes, the real value | No: `undefined` |
| `ctx.api.<slug>`, OpenAPI and GraphQL connections | Yes | No |
| `ctx.api.<slug>` for a SQL connection, `ctx.mcp.<slug>` | No: they call back to the API with an agent identity, which the run does not have | No |
| `ctx.fs`, `ctx.sh` (agent-fs), and its key `AGENT_FS_API_KEY` | No | No |

The identity on `ctx.swarm` does not change: the run presents the extension credential, and the runtime grants decide each call. The run never gets a key to the swarm API. The reserved keys (`API_KEY`, `AGENT_SWARM_API_KEY`, ...) and the API-only keys never resolve (`src/be/swarm-config-guard.ts`). A config value or a binding that holds the swarm API key or a swarm token (`aswt_`, `aseph_`, `aseext_`) under another name is left out too. When the credentials cannot be resolved, the run fails. A failed OAuth refresh fails only the requests that use that binding, with an error that names the authorization. Every later version of the installation keeps this access, also when its scripts change. To end it, uninstall the extension and install it again.

In principal mode, every `ctx.swarm` call presents a short-lived credential (`aseext_`, `src/extensions/principal.ts`) bound to the installation and version, with no agent ID. Only its sha256 is stored, in `extension_run_credentials` (migration 464), so a scheduled or workflow script can reach any API replica. A credential ends when its run ends, after 15 minutes, or when the installation is disabled, auto-disabled, uninstalled or activates another version. A hook's credential renews in its last minute: calls at the same time share one renewal. The credential of a scheduled or workflow script also records its run (the schedule's script run, or the workflow step and its origin chain), so the rows its calls create point back at that run, as for an agent's script run token. The SDK sends every method to `/api/mcp-bridge`, the only route that accepts it, returns the REST shape for `kv_get`, `kv_getOrNull`, `kv_set`, `kv_incr`, `kv_delete`, `kv_del`, `kv_list`, `config_get` and `db_query` (`{ error }` with 403 or 400 for a tool refusal), and `{ tasks }` with the `get-tasks` rows for `task_list`, whose REST-only filters do nothing, and sends the `ttlSeconds` alias of `kv_set` as `expiresInSec`. Each call checks that the installation is enabled with that version active, then checks the grant (`extension.runtime` in `src/rbac/can.ts`). `ctx.state` calls the same tools in process. A disable, an upgrade or a revoke applies to the next call.

In legacy mode, every `ctx.swarm` call uses the agent ID.
The server assigns `callOrigin: "extension"` only when the request carries both the registered `ext:<name>` agent ID and the per-process bridge token (`X-Extension-Token`, held only by the in-process SDK). An agent header alone yields the ordinary `script-sdk` origin.
Extension-originated calls bypass `pre.tool.call` and `post.tool.call`.
This rule prevents tool-hook recursion.

Task creation also maps the creator agent (legacy) or the extension principal back to its extension.
The boundary skips that extension during its own task creation. Schedule events skip the extension that manages the schedule.

A handler that calls an external API reads its credential from `process.env`, not from `ctx.swarm.config_get`.
The script SDK scrubs every response, so `config_get` with `includeSecrets` returns `[REDACTED:<name>]`, and a plain `fetch` has no egress substitution.
The API process loads global `swarm_config` rows into `process.env` at boot and on config reload.
Read it under a fixed variable name, and take the target host from a fixed variable too.
Do not put the variable name or the host in extension config: config is lead-writable, so either field lets a lead make the API process read any env secret and send it to any host.
Refuse a non-https host (see `templates/extensions/deploy-awareness`).

#### Image rollback

An image from before migration 472 does not know the `page` asset kind. Its strict manifest schema refuses `assets.pages`, so it cannot load, update or uninstall an installation that ships pages. Before you roll the image back past this release, uninstall every extension that ships pages. Pages that hold user data stay, released to the user. That image has no limit on what their code can call.

An image from before migration 471 does not know `setup.script`. Its strict manifest schema refuses the key (`Unrecognized key: "script"`): an install fails with that error, and it cannot load, update or uninstall an installation that declares one. Before you roll the image back past this release, uninstall every extension that declares `setup.script`.

An image from before migration 470 does not know `setup`. Its strict manifest schema refuses the field, so it cannot load, update or uninstall an installation that declares one. Before you roll the image back past this release, uninstall every extension that declares `setup`.

An image from before migration 463 (main before step 6a) has no identity mode. Its enable, `activate-version` and install call `ensureExtensionAgent` for every installation. So one enable, activation or reinstall on that image gives a principal-mode installation an `ext:<name>` agent, with Lead equivalence. Before you roll the image back past this release, disable or uninstall every principal-mode installation (`identityMode: principal` in `GET /api/extensions`). Or accept the trust model of that image for them.

An image from before migration 464 (migration 463 only, or main) does not run the scripts of a principal-mode installation as the extension. It runs an enabled schedule of the extension as `"schedule"`, and a script node of a workflow that an event triggers as `"workflow"`, both with the operator key. Before you roll the image back past this release, disable each principal-mode installation that manages schedules or workflows. A disable turns off its schedules and workflows.

An image from before migration 466 does not know the `app` asset kind. Its strict manifest schema refuses `assets.apps`, so it cannot load, update or uninstall an installation that ships apps. Before you roll the image back past this release, uninstall every extension that ships apps. Apps that hold rows stay, released to the user.

An image from before migration 465 does not know agent profiles. Its strict manifest schema refuses `assets.agentProfiles`, and it has no asset adapter for the `agent-profile` kind, so it cannot load, update or uninstall an installation that ships profiles. Its supervisor also gives a worker created from a profile the global `TEMPLATE_ID` again. Before you roll the image back past this release, uninstall every extension that ships agent profiles (an `agent-profile` row in its assets). Workers created from a profile keep their copy.

An image from before migration 467 ignores the additive `extensions.source` column (`legacy`, `catalog`, `inline`, `builtin`, `registry`; default `legacy`). Existing installations stay `legacy` and keep working on rollback. It has no execution rules for built-in assets, so a swarm with the built-in extensions installed must first go back to a seeded swarm (see "Turn the switch off"). A swarm without the switch needs no extra step.

### Provenance (`extensions.source`)

`extensions.source` (migration 467) records where each installation came from: `catalog` for a predefined catalog install, `inline` for an inline install, `builtin` for the trusted boot installer, `registry` for an admin install from the remote registry, and `legacy` for rows that existed before migration 467. No HTTP route or MCP tool accepts a `source` override. The column never changes across metadata or version updates. A catalog or inline install targeting a `builtin` extension returns 409, and a built-in install refuses to overwrite an existing `legacy`, `catalog`, `inline`, or `registry` extension. A registry install and an install from another source never write to the same row (409): uninstall the extension first.

## Runtime grants

An administrator grants runtime operations to one stored version of an installation: the active one, or another one before it becomes active.
An install or an activation can also grant them (see "Install is consent" below).
A grant binds to that version and to the content hash of its stored snapshot.
The code is `src/extensions/runtime-grants.ts`. The table is `extension_permissions` (migration 460).

A principal-mode installation can use only its own state and its granted operations. A legacy installation ignores grants.

| Family | What a principal-mode extension may do |
|---|---|
| `db-query`, `get-config`, `get-tasks`, `slack-post`, `system-one-decide` | Only with a grant. `get-config` always returns masked secrets. |
| Task, workflow, script and app data tools (below) | Only with a grant, and only on its own work. |
| `kv-get`, `kv-list`, `kv-set`, `kv-incr`, `kv-delete` on `extension:<id>` | No grant needed: its own state. Other workers cannot write it; the Lead can. |
| The same KV tools on a shared `ext:<namespace>` | Only with `kv-namespace:ext:<namespace>`. |
| A tool of the deny-list | Never, also with a grant row. |
| Every other tool, namespace or verb | Never. |

### What a grant covers

Taras approved this model on 2026-12-20:

1. A grant for a tool is consent for the RBAC checks inside that tool. The MCP bridge sets `tool` on the principal for each call. `can()` then lets a verb pass only inside that granted tool, and only for a verb in `EXTENSION_TOOL_VERBS` (`src/rbac/can.ts`). The resource must be in the extension's scope: a task must have the extension as its creator, and an app must be currently managed by the extension (`managedByExtensionId`). Any other verb or resource fails, so a new check in a tool stays closed until someone adds it.
2. The extension is the actor. `extensionActorId` (`extension:<id>@<version>`) is the creator of a task it sends, or that its extension schedule or a workflow `agent-task` node creates, the `agentId` of its script runs, and `createdBy`/`updatedBy` of app rows it writes. It is never a synthetic agent, the operator key or the installer.
3. A deny-list never opens (`EXTENSION_DENIED_OPERATIONS` and `EXTENSION_DENIED_PREFIXES` in `@desplega/extensions/runtime-operations`).

The deny-list holds:

- configuration: `set-config`, `delete-config`, `list-config`;
- people, roles and credentials: `manage-user`, `user-roles`, `credential-bindings`, `get-oauth-access-token`, `script-apis`, `script-connections`;
- every `extension-`, `runtime-pool-`, `runtime-controller-` and `mcp-server-` tool;
- code and schema writes: `script-upsert`, `script-delete`, `create-workflow`, `update-workflow`, `patch-workflow`, `patch-workflow-node`, `delete-workflow`, `create-schedule`, `delete-schedule`, `skill-create`, `skill-update`, `skill-delete`, `skill-install`, `skill-install-remote`, `set-prompt-template`, `delete-prompt-template`, `app-upsert`, `app-patch`, `app-patch-node`, `app-rollback`, `create_page`, `delete-page`;
- Slack channel writes: `slack-create-channel`, `slack-invite-to-channel`, `slack-archive-channel`, `slack-delete`, and `create-channel`, `delete-channel`.

`isGrantableRuntimeOperation` refuses these tools, so the grant API answers 400. The rule fails closed: a grant row counts only for a grantable operation. A row that a direct database write left opens nothing. The bridge checks the grant before the SDK allowlist, so a denied tool gets its own reason.

Scope of each task, workflow, script and app data tool:

| Tool | RBAC verbs the grant covers | Scope | Actor recorded |
|---|---|---|---|
| `send-task` | `task.parent.attach` | A new task. Only the fields in `EXTENSION_SEND_TASK_FIELDS` (below). A parent and each `dependsOn` task must be tasks that the extension created. A personal asset key needs a user, so only `shared/` keys pass. | `creatorAgentId` |
| `get-task-details` | `task.read.own` | A task that the extension created | none (a read) |
| `list-workflows` | none | The workflows that this extension manages (`extension_assets` state `managed`) | none |
| `get-workflow`, `list-workflow-runs` | none | A workflow that this extension manages | none |
| `get-workflow-run` | none | A run of such a workflow whose stored principal is the extension: a run that a person, a schedule, a webhook or the extension started | none |
| `trigger-workflow` | none | A workflow that this extension manages. From a hook only. Before a run exists, it refuses a definition with a node outside the node rule (below), secret or env input, a workflow that needs setup (code `needs_setup`), and a start past the active-run limit (code `too_many_runs`). The engine refuses the start, with no run, when the workflow left the extension or the calling version is no longer active when the run pins it. The run acts as the extension. `wait` defaults to false for an extension: its hook has a short time limit, and a `pre` hook holds the request of its event. Its idempotency key is scoped to the extension (`extension:<id>`). | `workflow_runs.triggeredByAgentId` |
| `retry-workflow-run` | none | A failed run of such a workflow that the running version started (`triggeredByAgentId` is its actor ID) and that acts as that version (`extensionOwnsRun` with `startedByIt`). From a hook only. Not a run of a person, a schedule or an older version. The active-run limit applies. | the run keeps its starter |
| `script-run` | none | By `name` only: a global script that this extension manages, unchanged since install (`ownScriptBinding` in `src/extensions/managed-run.ts`). No `source`, `object`, `executor`, `idempotencyKey`, other `scope` or `fsMode`. From a hook only: a call from inside a script run (a credential with run provenance) is refused, so runs never nest. The run gets a new credential of the active version. | `script_runs.agentId` |
| `app-list` | none | The apps that this extension manages (`extension_assets` kind `app`, state `managed`) | none |
| `app-get` | `app.use` | An app that this extension currently manages (not detached, not replaced). Skips agent-fs source listing (`sourceFiles`). | none |
| `app-query`, `app-rows-list`, `app-row-get` | `app.use` | Rows and named queries of an app that this extension currently manages. `swarm:task` ref expansion returns only `{ id }`. | none |
| `app-row-create`, `app-rows-create`, `app-row-patch`, `app-row-delete`, `app-rows-delete` | `app.use` | Row writes in an app that this extension currently manages. Source-bound columns and sync join keys stay read-only. | `row.createdBy`, `row.updatedBy` |
| `memory-store` | none | Stores a `scope: "agent"` memory owned by this extension (`agent_memory.agentId = "extension:<id>"`), capped at 16 KB (`EXTENSION_MEMORY_CONTENT_MAX_BYTES`). Refuses `scope: "swarm"`, `/longterm` and `/learnings` keys or names, and foreign `taskId` values. | `agent_memory.agentId` (`extension:<id>`), `agent_memory_version.changedByAgentId` and event `actorAgentId` (`extension:<id>@<version>`) |
| `memory-edit` | `memory.edit.any` | Edits or moves only a `scope: "agent"` memory owned by this extension (`agentId === "extension:<id>"`), capped at 16 KB. Refuses `scope: "swarm"` and moves into `/longterm` or `/learnings`. | `agent_memory_version.changedByAgentId` and event `actorAgentId` |
| `memory-delete` | `memory.delete.any` | Deletes only a `scope: "agent"` memory owned by this extension (`agentId === "extension:<id>"`). | event `actorAgentId` |
| `memory-search`, `memory-get` | none | Reads only `scope: "agent"` memories owned by this extension (`agentId === "extension:<id>"`), without bumping `accessCount` or resolving swarm links. | none (a read) |
| `memory-read-swarm` | none | Separate grant that opens shared `scope: "swarm"` memories (written by agents and people) on `memory-search` and `memory-get`, without bumping `accessCount`. Private memories of agents and people stay unreadable. | none (a read) |
| `task-content-read` | none | Separate grant that lets task hooks (`post.task.*`, `pre.task.followUp`, `pre.task.steer`, `pre.heartbeat.remediate`) receive full task content (text, title, output, progress, failure reason, requester profile, metadata, attachments, steering message, follow-up summary, blocked description). Without it in principal mode, those hooks still run and receive only the reduced task (`id`, `status`, timestamps, `agentId`, `parentTaskId`, `taskType`, `tags`, `source`, `creatorAgentId`). This grant covers task events only: it does not cover `pre.task.create` (creation gates need the proposed text) or tool-call hooks (`pre.tool.call` and `post.tool.call` still carry tool arguments and results such as `store-progress` and `get-task-details`). | none (hook payload) |
| `slack-post` | `integration.slack.post` | Posts a message or card to Slack as this extension, accepting the same targets as before (channels and direct messages). Refuses reserved Swarm button `action_id` values (including `task_feedback`) and external Slack Connect channels. | `username` (`extension.name`), `slack_messages.created_by` (`extension:<id>@<version>`) |
| `slack-start-thread` | `integration.slack.thread.start` | Starts a new top-level thread in a Slack channel only (`C...` or `G...`, verified via `conversations.info` to refuse `is_im`, `is_mpim`, and lookup failures) and returns `{ channelId, ts, messageTs }` for threading with `slack-post`. Refuses reserved `action_id` values (including `task_feedback`) and external channels. | `username` (`extension.name`), `slack_messages.created_by` (`extension:<id>@<version>`) |
| `slack-update` | `integration.slack.update` | Edits in place only a Slack message that this extension itself posted (proven by `slack_messages.created_by` matching this extension's ID across versions). | original `username` preserved on Slack |
| `chat-post` | `integration.chat.post` | Posts text or a card to a verified non-DM Chat SDK channel or thread with a fixed `[Extension: <name>]` sender prefix (Chat SDK has no native per-message username). Refuses file attachments, direct messages, group DMs, and adapters that cannot prove a channel target (such as Rocket.Chat). Verifies live channel metadata with the platform API and fails closed on lookup errors: Slack (`conversations.info`, refusing `is_im`, `is_mpim`, and `SLACK_BLOCK_EXTERNAL_CHANNELS`), Discord (`GET /channels/{id}`, refusing DM/GroupDM and guild mismatches), Telegram (`getChat`, requiring `group`, `supergroup`, or `channel`), and Teams (requiring a base conversation ID ending in `@thread.tacv2`, never trusting `:channel` or accepting `@thread.v2` group chats). Skips the extension's own `post.chat.message` hook. | `[Extension: <name>]` prefix and outbound event `actorId` (`extension:<id>@<version>`) |
| `request-human-input` | none | Creates a detached human approval request (no `sourceTaskId`, no `config` question type) with title prefixed `[Extension: <name>]`. The human's answer arrives through `post.approval.resolved`. | `approval_requests.createdByAgentId` (`extension:<id>@<version>`) |
| `cancel-approval-request` | `approval.cancel.any` | Cancels only a pending approval request that this extension itself created (`createdByAgentId` matching this extension's ID across versions). Refuses foreign or unknown IDs before inspecting status. | `approval_requests.resolvedBy` (`extension:<id>@<version>`) |

`poll-task`, `store-progress`, `defer-task` and `task-action` stay closed: they act for the calling agent as assignee or claimant, and an extension has no agent. `cancel-task` and `steer-task` stay closed too. `app-action-run`, `app-sync`, `app-action-status`, `app-catalog`, `app-history` and `app-diff` stay closed: `app-action-run` and `app-sync` can launch tasks without `send-task` checks, pull all tasks through `swarm-tasks` or run a detached script as the Lead, `app-action-status` is excluded from the script SDK, `app-catalog` is schema-authoring reference only, and `app-history` and `app-diff` require `app.manage`. `memory_rate` stays closed: it requires an agent and a `sourceTaskId` with a prior `memory_retrieval` row and updates swarm-wide usefulness posteriors.

Memory writes (`memory-store`, `memory-edit`, `memory-delete`) share a separate per-minute budget of 60 calls per installation, per API process (`EXTENSION_MEMORY_WRITES_PER_MINUTE`), bounding DB writes and background embedding calls. Content is capped at 16 KB (`EXTENSION_MEMORY_CONTENT_MAX_BYTES`). Extension memories are excluded from dreaming, Lead recall, and shared memory readers, and are deleted with their versions, links, and search index rows when the extension is uninstalled (upgrades and rollbacks keep them). Non-extension routes (`POST /api/memory/index`, `inject-learning`, `memory-store`) refuse any `extension:` memory owner. Extension writes skip the writing extension's own `pre.memory.write` and `post.memory.changed` handlers via `extensionIdForCreator`. Omitting `scope` on `memory_search` defaults to the extension's granted read scope (`agent`, `swarm`, or `all`); an explicit `scope` outside its grants is refused with `code: "forbidden"`. `ctx.swarm.memory_delete({ id })` maps `id` to `memoryId` on the MCP bridge.

Seeded memory-reader gate: `memory-store` and `memory-edit` cannot be granted or carried into an activated version while any seeded `agent_memory` reader script (`SEEDED_MEMORY_READER_SCRIPTS` in `src/be/seed-scripts/index.ts`) has an edited or un-updated global copy, because the seeder preserves edited copies and their queries may lack the `extension:` owner exclusion filter. The gate applies to `PUT` and `PATCH /api/extensions/{id}/runtime-grants`, install-is-consent grant planning, and version activation or upgrade. The refusal names the edited scripts; restore the seeded version of those scripts and grant again. `memory-delete`, `memory-search`, `memory-get`, and `memory-read-swarm` are not gated. An operator who edits one of these scripts after the grant must keep the owner filter.

Chat and human input notes: `slack-post`, `slack-start-thread`, `slack-update`, `chat-post`, and `request-human-input` share a separate per-minute budget of 60 calls per installation, per API process (`EXTENSION_CHAT_POSTS_PER_MINUTE`). `cancel-approval-request` is outside that posting budget so an extension can still cancel its own pending requests. An extension can never answer an approval request on behalf of a person (its run credential works only on `/api/mcp-bridge`, and no MCP tool answers approvals). Closed chat tools stay refused: `slack-reply` and `chat-reply` act on an agent's task or inbox thread and mark replies sent; `slack-upload-file` reads API disk or uploads up to 1 GB with no sender name or actor record; `slack-read`, `slack-download-file`, `slack-list-channels`, `chat-read-thread`, `read-messages`, and `list-channels` read channel history, private metadata, or files; `chat-open-dm` opens personal DMs; `slack-leave-thread`, `register-chat-channel`, and `unregister-chat-channel` alter bot routing; `post-message` requires an `agents` foreign key and interprets `/task ` mentions as commands; WhatsApp tools send personal DMs outside the script SDK; and Slack/internal channel mutations remain on the hard deny-list.

`send-task` fields an extension may set (`EXTENSION_SEND_TASK_FIELDS` in `src/extensions/extension-task.ts`): `task`, `agentId`, `routingReason`, `routingNote`, `key`, `status`, `tags`, `requiredCapabilities`, `priority`, `dependsOn`, `onDependencyFailed`, `parentTaskId`, `dir`, `vcsRepo`, `model`, `modelTier`, `allowCustomModel`, `effort`, `profile`, `modelGroup`, `allowDuplicate`, `outputSchema`. Any other field it sets is refused, for example `requestedByUserId`, `startSession`, `leadOnly`, `offerMode`, `followUpConfig`, `metadata`, `allowRedelegation`, `taskType` and the Slack fields. `taskType` is refused because the server gives many types special behavior (`resume` inherits the parent's follow-up and metadata). The stored task text starts with a fixed line that names the extension (`extensionSenderLine`), so the assignee sees who sent it. The duplicate check and the auto title read the text without that line (`withoutSenderLine`). A task with an extension creator counts as an untrusted sender for memory (`isUntrustedSenderTask`): its text and output never become agent or swarm memory, whatever its tags.

The same rules apply where the extension creates a task without a grant: the agent-task target of an extension schedule and an `agent-task` node of an extension workflow (see [Assets](#assets)). `src/extensions/extension-task.ts` holds them once: the field allowlist and the own-task check (`extensionTaskRefusal`), and the creating-call count. Each of the three paths sets `extensionActorId` as the creator before the `pre.task.create` hooks and adds the sender line after them (`extensionTaskText`). A text that is blank after the hooks is refused: the sender line alone would pass the non-empty check of `createTaskExtended` and give the assignee no instructions. The creator is enough for the memory rule and for the dispatcher skip (`extensionIdForCreator`), so the `task.created` event carries no extension field.

The actor ID is a security identity, so only the principal path writes it (`claimsExtensionActor`):

- A request whose `X-Agent-ID` starts with `extension:` gets 403 (`handleCore`, before any route or `/mcp`).
- An agent ID cannot start with `extension:` (`createAgent`).
- A script endpoint cannot run as an `extension:` ID.
- A non-extension memory write (`POST /api/memory/index`, `inject-learning`, `memory-store`) cannot set an `extension:` owner.
- A `pre.task.create` gate cannot set a creator with that prefix, and cannot change a creator that has it.

With that, the dispatcher skips the creating extension as it does for a legacy `ext:` agent (`extensionIdForCreator`): on the post events of its own tasks and on `pre.heartbeat.remediate` for them. Other skips still read only legacy agents.

A copy of a task that an extension created keeps the extension as its creator (`extensionCreatorOf` in `src/extensions/dispatcher.ts`): the reboot retry, the HITL follow-up, the Lead follow-up of a finished task and the budget refusal follow-up. The resume, the reroute decision and the pool starvation decision already kept it. So a `get-task-details` grant also reads these copies, with the Lead's output, logs and attachment pointers on the follow-ups. The extension does not receive the post events of these copies (the self-skip above), and their text never becomes memory. Taras approved this on 2026-12-21.

A run that an extension starts or retries executes only these nodes (`EXTENSION_RUN_NODE_TYPES` in `src/workflows/extension-run-nodes.ts`): `swarm-script` (a script of this extension, as the extension), `property-match`, `code-match`, `foreach` and `wait` in time mode. The check walks the body of a `foreach` and the executor of a `validation`. `trigger-workflow` and `retry-workflow-run` refuse any other node before the run starts (`forbidden`). `BaseExecutor.run` refuses it again for each executor call of a run whose `triggeredByAgentId` is an extension actor ID, because the tools check only the definition they read. It also refuses a `foreach` of more than 16 items (`EXTENSION_RUN_FOREACH_ITEMS`), so trigger data cannot fan a run out, and it takes one script run from the per-minute budget of the extension for each `swarm-script` node (below). Each refusal is `retryable: false`, so a node retry policy does not repeat it. The starter of a run never changes, so the check reads it once per run and keeps it in memory. This is narrower than a run of the same workflow that a person, a schedule or a webhook starts, which runs every node. The reason: a hook fires on untrusted events, at any rate. An `agent-task` node is refused too, although it creates its task as the extension under the shared count (below). The catalog has one extension workflow (`task-digest-report`, one `swarm-script` node), so the rule breaks no catalog extension. When the workflow leaves the extension, or another version becomes active, between the check and the pin of the run, `decideWorkflowRunPrincipal` refuses (`triggeredByExtension`) and the engine creates no run.

A run never starts another run: `trigger-workflow` and `retry-workflow-run` refuse a call from inside a script run of the extension (a credential with run provenance), as `script-run` does. So a `swarm-script` node cannot start its own workflow in a loop. A scheduled extension script cannot start an extension workflow with these tools either: an extension schedule can target the workflow directly. A hook that starts a run on the events of its own runs (`post.workflow.run.finished`) is bounded by the creating-call count: the 61st start in a minute is refused, and a refused start makes no run and no event, so the chain stops.

A principal-mode extension must take secrets from its operator settings, not from workflow input. A workflow input value `secret.NAME` or `${ENV_VAR}` is resolved with the server's authority, and an extension cannot hold `config.read.secrets`. So a run that acts as an extension (the extension manages the workflow, whoever starts it: a person, a schedule or a webhook) fails at start when its stored input holds such a value (`serverRefInputKeys`). Legacy-mode extensions and other workflows resolve it as before. Trigger data is never resolved as a server reference.

An installation may make at most 60 creating calls per minute (`EXTENSION_CREATE_CALLS_PER_MINUTE`): `send-task`, `trigger-workflow` and `retry-workflow-run` calls (`EXTENSION_CREATE_OPERATIONS`) and the `agent-task` nodes of its workflow runs share one count (`extensionTaskCreates` in `src/extensions/extension-task.ts`). The bridge answers the next such call with 429, and the next node fails. An extension schedule does not count. The count is in memory, per API process: with several replicas, each counts its own calls. It bounds a hook that starts work from the events of its own work. Script runs have their own budget: at most 60 per minute (`EXTENSION_SCRIPT_RUNS_PER_MINUTE`, `extensionScriptRunStarts`). `script-run` calls (429 after that) and the `swarm-script` nodes of the runs that the extension started or retried (the node fails) share it. Each run keeps the script limits (30 s wall clock).

At most 8 runs that an installation started or retried are in progress (running or waiting) at once (`EXTENSION_ACTIVE_RUNS`). The count reads the database, so it sees the runs of every process. Admissions of one installation are serialized per API process, from the count until the run row (or the reset of a retried run) is committed (`reserveExtensionRun`), so one process never admits more than the limit. With several API processes, concurrent starts in different processes can pass it together. `trigger-workflow` and `retry-workflow-run` refuse past it with code `too_many_runs`. This bounds parked runs, for example runs that hold a time `wait` of one day.

Worst case per installation per minute, per API process, for runs that the extension starts or retries: 60 runs started or retried, at most 8 in progress at once; 60 script subprocesses started, at most 8 at once; step rows bounded by the definition of the extension: its nodes plus at most 16 items per `foreach` execution. An extension whose routing nodes loop stops at `WORKFLOW_MAX_ITERATIONS` (100) node runs per walk, so about 6,000 step rows per minute without waits. With time `wait` nodes in the loop, a run walks again after each wait, up to `WORKFLOW_MAX_STEPS_PER_RUN` (500) steps, which needs at least 4 ticks of the 5 s wait poller. With 8 runs in progress, that is about 12,000 to 16,000 step rows per minute. Runs that a person, a schedule or a webhook starts are not counted, as before.

At most 8 script runs of a principal-mode installation are in progress at once (`EXTENSION_CONCURRENT_SCRIPT_RUNS`). The count covers every run that acts as the extension: `script-run` from a hook, the `swarm-script` nodes of its extension workflows (whoever starts the run), its scheduled scripts, and the script actions and sync passes of its apps. The gate is in `runScriptAsExtensionWithRunCredential` (`src/be/scripts/run-credential.ts`), which all these paths call. At the limit:

- A hook's `script-run` is refused at once with code `too_many_runs`. So a hook that does not wait for its runs cannot pile up processes.
- A scheduled fire is refused at once, because a wait would hold one of the scheduler's 5 fire slots (`MAX_CONCURRENT_FIRES` in `src/scheduler/scheduler.ts`), which every schedule shares. The fire writes a failed `script_runs` row with the error. The schedule's last error shows it too, unless real failures are counted: their cause stays. It does not count toward auto-disable and does not back off: the next occurrence fires as usual. A one-time schedule has no next occurrence, so its refused fire is lost, as any failed one-time fire is.
- A workflow node in the engine's walk waits for a slot, first in, first out (`createConcurrencyGate`). It waits at most half its own time budget, and at most 60 s (`extensionScriptRunWaitMs`, `EXTENSION_SCRIPT_RUN_WAIT_MS`). Then the step fails with an error that names the limit. The step watchdog counts the wait: a cancelled or timed-out step leaves the queue, the script gets only the rest of the budget, and a timeout says how long the step waited. A node whose run was cancelled during the wait does not run its script. The wait holds no database transaction and no credential.
- A node that the retry poller runs does not wait (`ExecutorMeta.noRunSlotWait`), because that poller is serial. Successor nodes that a poller walks, and the nodes of a workflow that a schedule starts, still wait: a refusal there would fail every extension fan-out of more than 8 nodes.
- At most 32 runs of one installation wait at once (`EXTENSION_SCRIPT_RUN_QUEUE`). The next one is refused at once with the same error.
- App runs never wait, and hold at most 4 of the 8 slots (`EXTENSION_APP_SCRIPT_RUNS` in `src/apps/extension-script.ts`). People and agents start them at any rate, so a burst of calls cannot take every slot from the hooks, workflows and schedules. A script action answers 429 `too_many_runs`, and nothing ran: the action's run row reads failed. A sync pass fails with an error that starts with `too_many_runs: `, which the sync status of that source shows (`ok: false`). A sync never waits because scheduled syncs (`app-sync-run`) hold one of the scheduler's fire slots, which every schedule shares. When every failed pass of a scheduled sync is such a refusal, the fire is skipped as a refused scheduled script is (above): no count toward auto-disable, no backoff. An edited `app-sync-run` copy runs in the sandbox and counts as before.

Legacy-mode installations and scripts of people are not limited by it. All these counts are in memory, per API process: with several replicas, each counts its own runs.

The new methods answer the tool result, not a REST shape: `data.task` for `task_get`, `data.data.result` for `script_run`.

A denied call is recorded in the run log and audited as `principalType` `extension`, `principalId` `<id>@<version>`. One `ctx.state` call writes one audit row. A denial fails the run and counts toward auto-disable. Exceptions for a `pre` handler, so that a gate never auto-disables itself into letting everything pass:

- A handler that still blocks or modifies after a denial keeps its result and counts nothing. A redaction gate keeps redacting.
- A handler that throws after a denial fails open for that event, as any failed `pre` handler does, and its failure counts nothing.

The grantable operations are in `packages/extensions/src/runtime-operations.ts`:

| Operation | SDK method | Shipped templates that call it |
|---|---|---|
| `db-query` | `ctx.swarm.db_query` | `sql-admin-only`, `comms-adherence-gate` |
| `get-config` | `ctx.swarm.config_get` | none |
| `get-tasks` | `ctx.swarm.task_list` | `task-digest` (its script) |
| `slack-post` | `ctx.swarm.slack_post` | `notify-on-complete` |
| `system-one-decide` | `ctx.swarm.systemOne_decide` | `slack-reply-gate` |
| `send-task`, `get-task-details` | `ctx.swarm.task_send`, `ctx.swarm.task_get` | none |
| `list-workflows`, `get-workflow`, `list-workflow-runs`, `get-workflow-run` | `ctx.swarm.workflow_list`, `workflow_get`, `workflow_listRuns`, `workflow_getRun` | none |
| `trigger-workflow`, `retry-workflow-run` | `ctx.swarm.workflow_trigger`, `workflow_retryRun` (its `id` is the run ID) | none |
| `script-run` | `ctx.swarm.script_run` | none |
| `app-list`, `app-get`, `app-query` | `ctx.swarm.app_list`, `app_get`, `app_query` | none |
| `app-rows-list`, `app-row-get`, `app-row-create`, `app-rows-create`, `app-row-patch`, `app-row-delete`, `app-rows-delete` | `ctx.swarm.app_rows_list`, `app_row_get`, `app_row_create`, `app_rows_create`, `app_row_patch`, `app_row_delete`, `app_rows_delete` | none |
| `memory-search`, `memory-get`, `memory-store`, `memory-edit`, `memory-delete` | `ctx.swarm.memory_search`, `memory_get`, `memory_store`, `memory_edit`, `memory_delete` (its `id` is the memory ID) | none |
| `memory-read-swarm` | shared `swarm` scope on `ctx.swarm.memory_search` and `ctx.swarm.memory_get` | none |
| `task-content-read` | full task content in task hooks (`post.task.*`, `pre.task.followUp`, `pre.task.steer`, `pre.heartbeat.remediate`) | `notify-on-complete` |
| `slack-start-thread`, `slack-update` | `ctx.swarm.slack_startThread`, `ctx.swarm.slack_update` | none |
| `chat-post` | `ctx.swarm.chat_post` | none |
| `request-human-input`, `cancel-approval-request` | `ctx.swarm.request_humanInput`, `ctx.swarm.approval_cancel` | none |
| `kv-namespace:ext:<namespace>` | `ctx.swarm.kv_*` with that exact namespace | `comms-adherence-gate` (`ext:comms-gate`), `slack-reply-gate` (`ext:slack-reply-gate`) |

`GET` is readable like the other extension routes.
`PUT` and `DELETE` need the `extension.grant` permission (`admin-user` rule in `src/rbac/legacy-policy.ts`):

- With RBAC on, only a user with the admin role may change grants. The operator key gets 403 `requires an admin user`, so each change names a person in `grantedBy`. A dashboard on the operator key acts as the user picked in it (`X-Swarm-User-Id`), on every extension route, when that user is an active admin. With RBAC off, any active picked user is recorded. The header is ignored with an `X-Agent-ID` and in a page session. The permission audit then names the user, with the reason `operator key, acting as this user`. Anyone who holds the operator key can send this header, as they can already mint a token of that user.
- With RBAC off, the operator key and dashboard users may change grants, so swarms without user accounts keep working.
- Agents get 403 in both modes, Leads and extension agents too.

```bash
curl "$API/api/extensions/<id>/runtime-grants" -H "Authorization: Bearer $KEY"

# $ADMIN_TOKEN: the personal token (aswt_...) of an admin user. With RBAC off, $KEY also works.
curl -X PUT "$API/api/extensions/<id>/runtime-grants" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"version":2,"contentHash":"<activeContentHash>","operations":["db-query","kv-namespace:ext:comms-gate"]}'

# Add and remove single grants. Other grants stay, also ones another admin changed meanwhile.
curl -X PATCH "$API/api/extensions/<id>/runtime-grants" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"version":2,"contentHash":"<activeContentHash>","add":["get-tasks"],"remove":["db-query"]}'

curl -X DELETE "$API/api/extensions/<id>/runtime-grants" -H "Authorization: Bearer $ADMIN_TOKEN"
```

- `GET` returns `activeVersion`, `activeContentHash`, the granted `operations`, `grantedBy` and `grantedAt`, and `staged`: the newest version above the active one, with the grants prepared for it (null without one).
- `PUT` replaces the whole list of one version. Send `version` and `contentHash` of a stored version: the active one or `staged` from `GET`, or another one from `GET /api/extensions/{id}/versions` before a rollback. A version that is not stored, or another hash, returns 409. An unknown operation returns 400. The limit is 64 operations. An empty list revokes that version's grants. The list is complete: an operation that the version has, or that its code uses, and that the list leaves out counts as removed, as with `remove` of a `PATCH`.
- `PATCH` adds `add` to and removes `remove` from the grants of one version, under the extension row lock (`changePermissions`). A grant that it does not name stays as it is. The version and hash rules are those of `PUT`. An operation in both lists, or no operation, returns 400. A result above 64 grants returns 400 and writes nothing. Its `changed` run names only the rows that it inserted or deleted, and a call that changed none (a retry) writes no run. The dashboard writes grants only with `PATCH`, so two admins never overwrite each other's grants.
- `DELETE` revokes every grant of the installation, for all versions.
- Each change writes a `lifecycle.runtime-grants.replaced`, `lifecycle.runtime-grants.changed` or `lifecycle.runtime-grants.revoked` run, with the version it changed. An automatic grant writes `lifecycle.runtime-grants.consented` (a caller who may grant), `lifecycle.runtime-grants.catalog` (catalog content) or `lifecycle.runtime-grants.carried` (kept on an upgrade, with the reason of each grant), with the calling agent.

`GET /api/extensions/{id}` returns `runtimeOperations` for the active and the staged version, and the install and `activate-version` responses return it for their version: `used` (grantable operations its hook and script code calls, from a scan of the source), `granted`, `ungranted` (used without a grant), `unsupported` (called, and no grant allows them) and `unmapped` (calls that the scan cannot match to a grant, see below). An install or an activation with consent grants `used`, so the scan decides automatic grants. It reads the syntax tree (TypeScript's parser), not the text: a comment, a string, or a method of another receiver (`foo.db_query(`) names nothing. It always reads the file that `manifest.assets.hooks` names (also `hooks.tsx`). It counts `ctx.swarm.<method>(` and `swarm.<method>(` calls, `ctx.db.query(` in a script as `db-query`, a `kv-namespace:ext:<namespace>` argument of such a KV call (literal or `const`), and `task-content-read` whenever a hook on a gated task event reads a content field or cannot be proven to read only reduced fields. The grants decide each call and hook payload at run time: a call that has no grant is denied, and a hook without `task-content-read` receives the reduced task shape.

Backward compatibility for `task-content-read`: legacy-mode extensions ignore grants and always receive the full task. On first boot after deploy, `upgradeExtensionTaskContentGrants` (`src/be/extensions/task-content-grant-upgrade.ts`) grants `task-content-read` once to the active version and every stored version of each existing principal-mode extension (and any stored principal-mode version of a legacy extension), committing the rows and the `seed_state` marker `extension-task-content-grant-v1` in one transaction. Later boots see the marker and skip, so a grant removed by an admin is never restored. Removing `task-content-read` through `PATCH`, `PUT`, or `DELETE` deletes it from every stored version of that extension in the same transaction so activating a staged or older version cannot bring it back. The exception is a `PUT` on a staged version: a list without `task-content-read` records the removal, so the upgrade does not keep it, and the active version keeps its own grant. Upgrading an extension whose active version holds `task-content-read` carries that grant onto the newly active version at activation time (`lifecycle.runtime-grants.carried`), including when activated with `force: true`, and also when the new code does not use it; rolling back to an older version does not.

A grant never outlives its version.
Each repository write that changes `activeVersion` deletes the grants of every other version in the same transaction: an upgrade, a rollback with `activate-version`, and a reinstall that activates. The grants prepared for the newly active version stay and apply.
An old version therefore never gets its old grants back. Before a rollback, review that version and prepare its grants.
A staged version keeps the grants of the active version. A write that keeps the active version changes no grant.
Uninstall deletes the grants through the foreign key. A reinstall gets a new installation ID and no grants.
`replacePermissions` runs in its own transaction and locks the extension row, so it runs before or after a concurrent activation. An activation that runs after it deletes the grants of every version but the new active one.

### Install is consent

An install, an upgrade, or an `activate-version` call (without `force`) grants the version the `used` operations of its code, in the same transaction, when someone consents (`grantConsent` in `src/extensions/runtime-grants.ts`):

- `admin`: the caller passes `extension.grant`. With RBAC on, that is an admin user. With RBAC off, it is the operator key or a dashboard user.
- `catalog`: the version has exactly the content hash of the catalog entry with its name in this image (`isCatalogContent` in `src/extensions/catalog.ts`). That code ships in the image and is reviewed in this repository, so any caller who passed `extension.write` (install) or `extension.activate` (activation) gets the grants, a lead or a worker too.

The task requester is never consent: a lead can name any requester on a task that it creates (`task.requester.assign`), so the server cannot prove that an admin asked.
The `extension-install` and `extension-activate-version` MCP tools return `autoGranted` in their data and text. They also return `carriedGrants` (see "An upgrade keeps its grants"). For an install that stays staged, `extension-install` also returns `staged`, `ungranted` (only the operations that wait for an admin) and `unsupported`, and says why in its text.
The call inserts only the operations that the version is not granted yet (`addPermissions`, `ON CONFLICT DO NOTHING` under the extension row lock). A grant row that exists stays as it is, with its `created_by` and `createdAt`.
`created_by` of a new row is the audit user of the call for `admin` consent, and null for `catalog` consent: the run log event names the consent, and the audit user of a lead (a task requester) never consents.
The install and `activate-version` responses list the added operations in `autoGranted`.
When the version would then hold more than 64 grants, the call grants nothing, says why in `autoGrantSkipped`, and goes on as without consent: an upgrade stays staged, an activation answers 409.
An `unsupported` operation is never granted. A failed grant write rolls back the install or the activation.
The catalog check of an activation hashes the stored manifest and files again: the stored hash alone does not count.
`config` is not part of the catalog content: a lead or a worker that installs a template chooses its configuration, for example the Slack channel of `notify-on-complete`.
A reinstall of the content of the active version after a rollback keeps that version active, and grants it: the newest version, with other code, does not take its place.

A version that would run as the extension (a principal installation, or a legacy one that activates a `principal` version) gets only its own grants.
`POST /api/extensions/{id}/activate-version` refuses it with 409 `runtime_grants_missing` while operations are left without a grant after the grants of the call: an `unsupported` one, or `ungranted` ones that the extension does not have yet when nobody consents (a lead or a non-admin user with content that is not catalog content). It lists those `operations`, the `granted` list of the version, and its `ungranted` list (the supported operations its code uses without a grant, also those that this call would have granted). A client grants the missing operations with `PATCH` (`add`), not with a `PUT` built from `granted`: another admin can change the grants meanwhile. `force` grants nothing: a client that forces an activation and keeps the supported calls working adds `ungranted` first. Nothing changes and nothing is granted: the active version keeps running. The check runs before the activation disables anything (`missingRuntimeGrants`).
An admin activates it, or grants the listed operations to that version first. Or send `force: true` to activate it without them: `force` grants nothing, and each call to an ungranted operation is then denied. The `extension-activate-version` MCP tool takes the same `force`.

An install of new content over an enabled extension activates it at once when the operator key, a dashboard user or a lead that may activate (`EXTENSION_ALLOW_LEAD_ACTIVATION`) installs it, no operation is left without a grant after the grants of the install, and nobody has to review a call that the scan cannot match. Otherwise the new version stays staged, and the response names what it waits for in `waitingOperations`.

To upgrade a legacy installation, install the new version. It activates with its grants, unless its code makes a call that no grant allows or can be matched to (see "The first upgrade of a legacy installation"). Its state moves to `extension:<id>`, and its old version stays available for a rollback, which keeps it a principal. When a lead installs content that uses an operation the old version did not use, or one that reaches less as an extension, it stays staged: an admin then activates it.

### An upgrade keeps its grants

Taras approved this rule on 2026-12-22. When nobody consents, an upgrade keeps the grants that the extension already has, for the operations its code uses (`keptRuntimeGrants` in `src/extensions/runtime-grants.ts`). An upgrade is an install that activates, or an `activate-version` call for a version above the active one. Only an operation that the extension does not have waits for an admin.
Two holds protect existing gates, because a `pre` hook fails open: calls that the scan cannot match, and legacy operations that reach less (both below).

- A principal installation has the grants of its active version. The new row keeps their `created_by`.
- A legacy installation has no grants. It has the operations that the code of its active version uses, from the same scan. The new row has `created_by` `system:extension-legacy-upgrade`, because no person granted it.
- The first upgrade of a legacy installation keeps only operations that reach as much for an extension as for the legacy agent: `EXTENSION_EQUAL_REACH_OPERATIONS` in `packages/extensions/src/runtime-operations.ts` (`db-query`, `get-config`, `slack-post`, `system-one-decide`, `task-content-read`), and an exact `kv-namespace:ext:<namespace>`. Any other operation, a new one included, keeps the version staged until an admin acts. `waitingOperations` then holds `name (reason)`, and the 409 message gives the reason. Later upgrades keep every grant. `get-tasks` is not on the list, because it ignores filters of `GET /api/tasks` such as `agentId`. One known difference stays: `get-config` never returns a secret unmasked, so a call with `includeSecrets` is `unmapped`. `db-query` gives an extension the same row and time limits as the legacy agent had (`DB_QUERY_HTTP_MAX_ROWS`, `DB_QUERY_HTTP_BUDGET_MS`).
- `carriedGrants` in the response lists what was kept, and `waitingOperations` (install) or `operations` (409) lists only what waits for an admin. `runtimeOperations.ungranted` of a staged version still lists every used operation without a grant row.
- One `lifecycle.runtime-grants.carried` run names each kept grant with its reason and the calling agent.
- A staged version gets no kept grant. The activation reads the active version again under the extension row lock (`lockRuntimeGrants`). When an operation it relied on is gone, it answers 409 and rolls back.
- A rollback keeps nothing. `force: true` keeps only `task-content-read`, as before. An unsupported operation stays refused.
- `memory-store` and `memory-edit` are not kept while the seeded memory-reader gate is closed. The 64 grant limit applies.
- When the code of a legacy active version cannot be read, nothing is kept from it.
- A version with `unmapped` calls stays staged without consent, also when it waits for no operation, and also for a rollback. With consent it activates, except on the first upgrade of a legacy installation. `waitingOperations` or `operations` names each call with its code, file and line.

`unmapped` holds each use of `swarm` that is not a direct call of a known method (`const s = ctx.swarm`, `ctx.swarm[method](...)`, `ctx.swarm` passed to unknown code), a KV call whose namespace no grant covers (not `ext:`) or the code does not show, and a `memory_search` call whose scope the code does not show. It also holds any other use of `ctx.db`, any use of `ctx.objects`, `ctx.sheets`, `ctx.boards` or `ctx.data`, a `kv_get` or `kv_getOrNull` call with `path`, `offset` or `limit`, and a `config_get` call with `repoId` or `includeSecrets`, or whose argument is not a plain object literal. The legacy agent may make such a call, and the extension may not or gets another answer. A `pre` hook fails open, so a gate would silently stop to block. A KV call without a namespace uses the extension's own state, so it is not reported. Neither are these forms, because the scan finds the calls on them: `const swarm = ctx.swarm`, `const { swarm } = ctx`, `ctx` passed to a helper, and `ctx.swarm` passed to a function of the same file whose parameter is named `swarm`. The scan is not a sandbox: it does not follow `Object.values(ctx)`. An admin's install or activation of a principal installation is consent, and its response still lists the calls in `runtimeOperations.unmapped`.

#### The first upgrade of a legacy installation

The first activation of a `principal` version moves a legacy installation to principal mode for good. A rollback to the old version does not bring its old access back. So consent does not settle `unmapped` calls there:

- An install by an admin (or of catalog content) stays staged. The legacy version keeps running. `waitingOperations` lists the calls, and the version still gets the grants that the scan can map.
- `activate-version` answers 409 `runtime_grants_missing`. `force: true` is how an admin confirms the move.
- Enable needs no check: it runs the active version and never activates a staged one.

When someone other than a Lead agent installs such a version over an enabled extension, or one with `unsupported` calls, `createHeldUpgradeTask` (`src/extensions/repair-task.ts`) creates one task for the Lead from the `extension.upgrade.held` template, after the install commits. The task never holds the calls, because they are code of the package author: it says where to read them. The requester is the user who installed it, when known. The row `<extension id>@<version>` in the reserved KV namespace `extension-upgrade-task` keeps it at one task per version. A failure is logged and never fails the install. A repeated install then tries again. Without a Lead there is no task.

#### The Lead task for a running extension that breaks

`requestRuntimeRepair` (same file) creates one task for the Lead from the `extension.runtime.broken` template in two cases: the swarm denied an operation in a hook run of a `principal` extension, or an extension of any identity mode became `auto-disabled`. A denial of a `legacy` extension stays a run log row only.

- The row `<extension id>@<active version>:denied` or `:auto-disabled` in `extension-upgrade-task` keeps it at one task per version and reason, across all API processes. A map in memory keeps later denied events away from the database.
- The dispatcher does not wait for the task, and a failure is only logged. The process then asks again at the next denied event after one minute. An auto-disable is one event, so a failure there leaves no task until the version is auto-disabled again.
- The task does not go through the `pre.task.create` hooks, so a broken gate cannot block its own repair. Its `post.task.created` event cannot create a second task.
- The text names a denied operation only when it is a tool name from `SDK_TOOL_NAME_MAP`. Any other name is text of the extension author. It never holds code or error messages.

A grant that an admin removed stays removed. The row of the active version is gone, so there is nothing to keep. A `seed_state` row (kind `maintenance`, key `extension-grant-removed:<id>:<operation>`) also records the removal for the whole installation, because two removals leave no other trace: one on a staged version while the active version still has the grant, and one on a legacy installation. `PATCH` records each operation in `remove`. `PUT` records what the version had, or its code uses, and the new list leaves out. On a staged version it also records `task-content-read` whenever the list leaves it out. `DELETE` records everything that the installation had. An admin's grant of the operation clears the record (`PUT`, `PATCH`, or an install or activation with `admin` consent). Catalog consent does not clear it. Catalog consent can still grant the operation to a version, as before. Uninstall deletes the records.
A removal from before this release has no record. It counts when the active version no longer holds the grant.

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
- Extensions install from the catalog. Inline installs are rejected unless `EXTENSION_ALLOW_INLINE_INSTALL` is on.
- Asset kinds are scripts, schedules, workflows, skills, agent profiles, apps, and pages. `hooks` is optional, but an extension needs hooks or at least one asset.
- No connections, config defaults, KV seeds, JSON pages, app rows, prompt templates, task templates, or `requires.repos`.
- No `lifecycle.setup` or `lifecycle.teardown`, and no `permissions`.
- A registry install is manual and admin-only: no automatic update, token or signature.
- A schedule cannot pick an agent or a model profile of the deployment. Those stay operator settings.
- Skills are never swarm-scope, and extensions do not install them on agents.
- The dashboard has no upgrade drift view. Skipped assets appear only in the API response.
- Scheduled script runs do not check extension hook state.
- The loader supports only one hooks file and no relative imports.
- Bun retains imported modules in its registry after source disposal.
