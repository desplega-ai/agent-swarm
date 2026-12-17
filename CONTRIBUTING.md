# Contributing to Agent Swarm

Thanks for your interest in contributing to Agent Swarm!

## Table of Contents

- [Development Setup](#development-setup)
- [Running the Project](#running-the-project)
- [Code Quality](#code-quality)
- [Pull Requests](#pull-requests)
- [Building](#building)
- [Releasing](#releasing)
- [Project Structure](#project-structure)
- [Adding New Tools](#adding-new-tools)

---

## Development Setup

### Prerequisites

- [Bun](https://bun.sh) (recommended) or Node.js 22+
- Git

### Install Dependencies

```bash
git clone https://github.com/desplega-ai/agent-swarm.git
cd agent-swarm
bun install
```

### Environment Setup

```bash
cp .env.docker.example .env
# Edit .env with your API_KEY
```

---

## Running the Project

### MCP Server

```bash
# STDIO transport (for local testing)
bun run start

# HTTP transport (for production)
bun run start:http

# With hot reload
bun run dev      # STDIO
bun run dev:http # HTTP
```

### MCP Inspector

The HTTP inspector targets the local Portless endpoint. Complete the [Portless setup](#local-development-with-portless) below, then start the API with `bun run dev:http` before launching the inspector:

```bash
bun run inspector:http # HTTP transport
```

### CLI Commands

```bash
# Run CLI locally
bun run cli setup
bun run cli setup --dry-run

# Run worker/lead
bun run worker
bun run lead

# Hook handler
bun run hook
```

### Docker Worker

```bash
# Build worker image
bun run docker:build:worker

# Run worker container
bun run docker:run:worker

# Run lead container
bun run docker:run:lead
```

### Local Development with Portless

[Portless](https://port1355.dev/) replaces port numbers with friendly domain URLs:
- API: `https://api.swarm.localhost:1355`
- UI: `https://ui.swarm.localhost:1355`

**One-time setup:**

```bash
bun add -g portless
portless trust                    # Add CA to system trust store
portless proxy start --https      # Start HTTPS proxy (runs as daemon)
```

**Usage:**

```bash
# Start API
bun run dev:http
# → https://api.swarm.localhost:1355

# Start UI (separate terminal)
cd apps/ui && bun run dev
# → https://ui.swarm.localhost:1355

# Or run API + lead + worker in Docker
docker compose -f docker-compose.local.yml up --build
```

**Environment:** Set these in your `.env`:

```bash
MCP_BASE_URL=https://api.swarm.localhost:1355
APP_URL=https://ui.swarm.localhost:1355
```

Update `.mcp.json`:
```json
{ "url": "https://api.swarm.localhost:1355/mcp" }
```

**Worktrees:** Each worktree gets a unique subdomain from the branch name. `.wts-setup.ts` handles this automatically.

**Without portless:** Use `bun run start:http` (no portless required).

---

## Code Quality

### Linting

```bash
# Check for issues
bun run lint

# Fix issues automatically
bun run lint:fix
```

### Formatting

```bash
bun run format
```

### Type Checking

```bash
bun run tsc:check
```

### Pre-commit

Run all checks before committing:

```bash
bun run lint && bun run tsc:check
```

Before you push, run `bun run check:local`: it adds the changed-file lint, drift, the unit-test allowlist (`bun run check:unit-test-allowlist`), affected tests and E2E checks that Merge Gate runs.

### Running Tests

```bash
bun run test:root
```

No extra environment variables are required. `src/tests/preload.ts` seeds a fixture `SECRETS_ENCRYPTION_KEY` into the process so that the `swarm_config` encryption layer boots cleanly under test.

---

## Pull Requests

Every PR description fills [.github/pull_request_template.md](./.github/pull_request_template.md). Keep its `**Why:**` and `**Risk:**` lines and its `##` headings, and replace each HTML comment with your text. The comments say what each part needs and how long it should be.

GitHub pre-fills the template only in the web UI. `gh pr create --body` and `--fill` skip it, and so does a coding agent that calls them. Write the body to a file, check it, then open the PR from the file:

```bash
bun scripts/check-pr-body.ts --title "<title>" --body-file /tmp/pr-body.md
gh pr create --title "<title>" --body-file /tmp/pr-body.md
```

The **PR Body** check runs the same script on every PR, and **Merge Gate** (the required check) fails while it is red. Edit the PR description to fix it; no push is needed. The detailed section rules are in the pull request block of [CLAUDE.md](./CLAUDE.md).

### Open a design issue first for big or core changes

Open an issue with the design before you write code when your PR will be over 400 code lines, or touches a core surface: DB migrations, task, agent or schedule types, or the public API or MCP tool schemas. Code lines exclude tests, docs, lockfiles and generated files. The issue says the problem, the shape you chose and the existing mechanisms you checked. Link it in the PR body's `## Design` section. A PR without one is asked for the issue before line review.

[REVIEW.md](./REVIEW.md) lists the invariants every PR is reviewed against. Three of them shape the PR body:

- **Existing mechanisms checked** (invariant 5): new core code says which extension hooks, workflows, scripts, skills or generic fields like task `metadata` you checked, and why they don't fit.
- **Why a migration** (invariant 6): a PR with a migration says what data it holds, why an existing column or `metadata` won't do, and how to roll back.
- **Recording** (invariant 8): a changed user flow gets one recording that starts at the user's trigger and ends at the outcome. A video of toggling a flag or a settings page does not count.

---

## Building

### Binary Builds

Create standalone binaries for Linux:

```bash
# x64
bun run build:binary

# ARM64
bun run build:binary:arm64
```

Output: `./dist/agent-swarm`

### Docker Images

```bash
# Build worker image
bun run docker:build:worker

# Push to registry (maintainers only)
bun run deploy:docker
```

---

## Releasing

Releases are **automated**: pushing a changed `version` in `package.json` to `main` triggers `docker-and-deploy.yml`, which builds and tags the Docker images, publishes the E2B templates, creates the git tag, publishes to npm, and cuts a GitHub Release. You never run `npm publish` / `docker push` / `gh release` by hand.

Your only job is the prep — bump the version and regenerate everything that derives from it:

```bash
# On a branch (not directly on main)
npm version --no-git-tag-version patch   # or minor / major — edits package.json only

bun run prepare-release                  # regenerates Chart.yaml + openapi.json + api-reference docs

# Commit the bump AND every regenerated file together, then open a PR → merge to main
git add package.json charts/agent-swarm/Chart.yaml openapi.json docs-site/content/docs/api-reference
```

`bun run prepare-release` (`scripts/prepare-release.ts`) runs `sync-chart-version` + `docs:openapi` and prints the changed files. If you bump the version without committing these regenerated artifacts, the merge-gate freshness/sync checks block the PR.

Full flow, what each CI job publishes, and how to verify: see [runbooks/release.md](./runbooks/release.md).

---

## Project Structure

```
agent-swarm/
├── src/
│   ├── cli.tsx          # CLI entry point (Ink/React)
│   ├── http.ts          # HTTP server entry
│   ├── server.ts        # MCP server setup & tool registration
│   ├── tools/           # MCP tool implementations
│   │   ├── join-swarm.ts
│   │   ├── poll-task.ts
│   │   ├── send-task.ts
│   │   └── ...
│   ├── be/              # Backend (database, business logic)
│   │   └── db.ts        # SQLite database
│   ├── commands/        # CLI command implementations
│   │   ├── worker.ts
│   │   ├── lead.ts
│   │   └── ...
│   └── hooks/           # Claude Code hooks
├── deploy/              # Deployment scripts
├── scripts/             # Utility scripts
├── docker-compose.example.yml
├── Dockerfile           # API server image
├── Dockerfile.worker    # Worker image
└── package.json
```

---

## Adding New Tools

### 1. Create Tool File

Create `src/tools/my-tool.ts`:

```typescript
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { createToolRegistrar } from "@/tools/utils";

export const registerMyTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "my-tool",
    {
      title: "My Tool",
      description: "What this tool does.",
      inputSchema: z.object({
        param1: z.string().describe("Parameter description"),
        param2: z.number().optional().describe("Optional parameter"),
      }),
      outputSchema: z.object({
        success: z.boolean(),
        message: z.string(),
      }),
    },
    async ({ param1, param2 }, requestInfo, _meta) => {
      // requestInfo.agentId - caller's agent ID
      // requestInfo.sessionId - session ID

      // Your implementation here

      return {
        content: [{ type: "text", text: "Result message" }],
        structuredContent: {
          success: true,
          message: "Result message",
        },
      };
    },
  );
};
```

### 2. Register in Server

Edit `src/server.ts`:

```typescript
import { registerMyTool } from "./tools/my-tool";

export function createServer() {
  // ...existing code...

  // Register under appropriate capability
  if (hasCapability("my-capability")) {
    registerMyTool(server);
  }

  return server;
}
```

### 3. Update Documentation

```bash
bun run docs:mcp
```

---

## Coding Guidelines

See [CLAUDE.md](./CLAUDE.md) for:

- Bun-specific APIs and patterns
- Testing conventions
- Frontend development with HTML imports

### Key Points

- Use Bun instead of Node.js (`bun run`, `Bun.serve()`, `bun:sqlite`)
- Use Zod for schema validation
- Return both `content` (text) and `structuredContent` (JSON) from tools
- Group tools by capability (core, task-pool, messaging, profiles, services)
