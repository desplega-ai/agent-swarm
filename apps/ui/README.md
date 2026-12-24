# Agent Swarm Dashboard

The dashboard is a React and Vite application for operating an Agent Swarm deployment.

## Local development

Run these commands from `apps/ui`:

```bash
bun run dev
bun run build
bun run lint
bunx tsc -b
```

The development server proxies API requests to `http://localhost:3013`. Set
`VITE_PROXY_TARGET` to use another local API origin.

The [product brief](./PRODUCT.md) and [design guide](./DESIGN.md) describe the dashboard.
The [component guide](./docs/primitives.md) covers shared controls and confirmation dialogs.

## Alpha feature flags

A dashboard feature that is not ready for every swarm sits behind a global configuration key
`AS_FF_<NAME>`. The feature shows only on a swarm that sets the key to `true`. Every other swarm
has no sidebar entry, no search entry and no route for it.

| Key | On without the key | Feature |
|---|---|---|
| `AS_FF_MARKETPLACE` | From API 2.23.0. Set `false` to turn it off. | The Marketplace: find and install extensions. The dashboard calls it by `MARKETPLACE_NAME` in `src/lib/marketplace-name.ts`. |
| `AS_FF_NEW_INBOX` | No | The Inbox: one page that shows a person what waits for them, one item at a time. |

Set the key in Settings, Configuration, as a global value. The dashboard reads the configuration
rows, so an environment variable of the API process alone does not turn a feature on. To add a
flag, add its name to `FeatureFlag` in `src/lib/feature-flags.ts`, gate each entry point with
`useFeatureFlag`, and add a row to this table. When the feature ships to everyone, add its release
to `ON_SINCE` in the same file: the hosted dashboard also serves older swarms, which still need the key.

## Fixed deployment configuration

A dedicated UI deployment can connect to one swarm without showing connection or user switchers.
Set these Vite build variables:

| Variable | Purpose |
|---|---|
| `VITE_API_URL` | Fixed Agent Swarm API origin. |
| `VITE_API_KEY` | Fixed API credential. Required with `VITE_API_URL`. |
| `VITE_USER_ID` | Fixed user identity. Requires the URL and key. |
| `VITE_DEMO_MODE` | Shows the diagonal live demo ribbon when set to `true` or `1`. |

The URL and key replace stored connections and disable all connection changes. URL connection
parameters cannot override them. The Connections settings page remains available in read-only mode.

`VITE_USER_ID` resolves against the connected swarm user directory. The UI hides identity controls
and disables identity changes. Use an existing user ID from that swarm.

All `VITE_*` values become public browser bundle data. Use a restricted demo credential and a
demo-safe API deployment. Never place a private operator credential in `VITE_API_KEY`.

Copy `.env.demo.example` to an ignored local Vite environment file for local testing. Deployment
platforms such as Vercel can provide the same values as project build variables.
