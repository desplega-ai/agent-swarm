# Extension templates

Predefined extensions. These templates are the only install source: the API installs an extension by name from this catalog.

Each folder holds exactly one `manifest.yaml`, `manifest.yml`, or `manifest.json`, one `listing.json` (or `listing.yaml` / `listing.yml`) for marketplace metadata, the files the manifest references, and an optional `README.md`. The folder name must equal the manifest `name`. The listing file is validated by `bun run build:extension-catalog` against `ExtensionListingSchema` and against the extension's hook events and declared assets, and it is excluded from `bundleContentHash`. Point new extension files at the published JSON Schemas for editor completion and CI validation:

- YAML manifest: `# yaml-language-server: $schema=https://docs.agent-swarm.dev/schemas/v1/extension-manifest.schema.json` on the first line.
- JSON manifest: `"$schema": "https://docs.agent-swarm.dev/schemas/v1/extension-manifest.schema.json"` (existing JSON templates keep `"../manifest.schema.json"` so their `bundleContentHash` does not change for already-installed swarms).
- JSON listing: `"$schema": "https://docs.agent-swarm.dev/schemas/v1/extension-listing.schema.json"`.

| Name | Event | What it does |
|---|---|---|
| `github-sender-allowlist` | `pre.task.create` | Blocks GitHub webhook tasks from senders outside configured allowlists |
| `require-ticket-ref` | `pre.task.create` | Blocks REST, MCP, and Slack tasks that do not name a ticket |
| `notify-on-complete` | `post.task.completed`, `post.task.failed` | Posts a summary to a Slack channel |
| `deploy-awareness` | `pre.task.create` | Appends a one-line note to new tasks while a Dokploy deploy is in progress |
| `slack-agent-router` | `pre.slack.route` | Routes Slack asks to a chosen agent by keyword or channel instead of the lead |
| `slack-reply-gate` | `pre.task.create` | Asks Jev (TypeSafe or OpenRouter) whether Lead should answer a Slack thread follow-up; in `enforce` drops the wake-up and marks the message :mute: |
| `comms-adherence-gate` | `pre.tool.call` | Asks Jev (TypeSafe or OpenRouter) whether a Slack task's final output matches the requester's comms preferences and latest request; in `enforce` blocks a non-adherent completion once per task |
| `require-verification-note` | `pre.tool.call` | Refuses completion without a `Verified:` line in the output |
| `sql-admin-only` | `pre.tool.call` | Blocks `db-query` calls on tasks created by a non-admin user |
| `task-digest` | `post.task.completed`, `post.task.failed` | Ships the `task-digest-collect` script, the `task-digest-daily` schedule (09:00 UTC), the `task-digest-report` workflow, and the `task-digest-guide` skill |

A template can ship scripts, schedules, workflows (`workflows/*.yaml` or `.json`), skills (`skills/<dir>/SKILL.md` plus optional `files/**`), Swarm Apps (`apps/*.json`), and pages (`pages/*.html` or `.svg`). Every asset name starts with `<name>-`, including the workflow `name` and the `SKILL.md` frontmatter `name`. Schedules, workflows, and skills stay off until the extension is enabled. An extension skill is global: install it on each agent with `skill-install` after you enable the extension.

Install one by name with `POST /api/extensions/install`, the `extension-install` MCP tool, or the catalog page at Settings, Extensions, Install extension. Inspect catalog listings with `GET /api/extensions/catalog` and full files with `GET /api/extensions/catalog/{name}`. Then enable it:

```bash
bun scripts/extensions/install-template.ts require-ticket-ref --config '{"pattern":"\\bDES-\\d+\\b"}'
bun scripts/extensions/install-template.ts task-digest --enable
```

Add `--validate-only` to check the working-tree template without calling the API.

After you add or edit a template, regenerate the catalog and commit it. The API server reads `src/extensions/catalog.generated.json`, not this folder:

```bash
bun run build:extension-catalog
```

If you change `ExtensionManifestSchema` in `packages/extensions/src/schemas.ts`, run `bun run build:extension-schema` to regenerate `templates/extensions/manifest.schema.json` and `docs-site/public/schemas/v1/extension-manifest.schema.json`. If you change `ExtensionListingSchema` in `packages/extensions/src/listing.ts`, run `bun run build:extension-listing-schema`.

The hook contract is served at `GET /api/extensions/type-defs`. The `swarm-extensions` seeded skill teaches agents the same flow.
