# Publishing documentation

From `docs-site`, run `pnpm install` and `pnpm build` to check the published site.
Add a page to its sibling `meta.json` to choose its position in the sidebar.

For a playbook, describe the reader's goal in `agent.when` or set `agent.offer: false`.
A guide can opt in with `agent.offer: true` and `agent.when`.
Run `bun run build:docs-index` from the repository root after changing those fields.

The API reference comes from route definitions. Run `bun run docs:openapi` from the repository root to regenerate it.
