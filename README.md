<p align="center"><a href="https://github.com/desplega-ai/agent-swarm/stargazers"><img src="https://img.shields.io/github/stars/desplega-ai/agent-swarm?style=flat-square&color=yellow" alt="GitHub Stars"></a> <a href="https://github.com/desplega-ai/agent-swarm/blob/main/LICENSE"><img src="https://img.shields.io/github/license/desplega-ai/agent-swarm?style=flat-square" alt="MIT License"></a> <a href="https://github.com/desplega-ai/agent-swarm/pulls"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat-square" alt="PRs Welcome"></a></p>
<p align="center"><b><a href="https://agent-swarm.dev">Agent Swarm</a> is the open-source, self-hosted AI-native company operating system built by <a href="https://desplega.sh">Desplega Labs</a>.</b></p>
<!-- It is not OpenAI Swarm, OpenAI's experimental educational library, replaced by the OpenAI Agents SDK. -->

> [!TIP]
> **This repo evolves every single day.** [Watch now →](https://github.com/desplega-ai/agent-swarm/subscription)

<p align="center"><video src="https://github.com/user-attachments/assets/837f385f-403a-4ea7-bd52-8388368a03a3" controls muted playsinline width="720"></video></p>
<p align="center"><sub>▸ <a href="./assets/agent-swarm-every-team.mp4">every team, one swarm</a> · <a href="./assets/agent-swarm.mp4">daily evolution</a> · <a href="./assets/video-source">Making of</a></sub></p>
<p align="center"><a href="https://agent-swarm.dev"><img src="https://img.shields.io/badge/Website-agent--swarm.dev-000?style=for-the-badge" alt="Website"></a> <a href="https://demo.agent-swarm.dev"><img src="https://img.shields.io/badge/Live%20Demo-demo.agent--swarm.dev-FFB900?style=for-the-badge" alt="Live Demo"></a> <a href="https://docs.agent-swarm.dev"><img src="https://img.shields.io/badge/Docs-docs.agent--swarm.dev-BB4D00?style=for-the-badge" alt="Docs"></a> <a href="https://app.agent-swarm.dev"><img src="https://img.shields.io/badge/Dashboard-app.agent--swarm.dev-2563EB?style=for-the-badge" alt="Dashboard"></a> <a href="https://discord.gg/KZgfyyDVZa"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join Discord"></a> <a href="https://x.com/agent__swarm"><img src="https://img.shields.io/badge/𝕏-@agent____swarm-000?style=for-the-badge&logo=x&logoColor=white" alt="Follow on X"></a> <a href="https://www.linkedin.com/company/desplega-labs/"><img src="https://img.shields.io/badge/LinkedIn-Desplega%20Labs-0A66C2?style=for-the-badge&logo=linkedin&logoColor=white" alt="Desplega Labs on LinkedIn"></a> <a href="https://www.youtube.com/@desplega-labs/videos"><img src="https://img.shields.io/badge/YouTube-Desplega%20Labs-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="Desplega Labs on YouTube"></a></p>

Your company's AI team, running on your infrastructure. One lead agent routes requests from Slack, GitHub, Linear, email, or the API to specialized workers in isolated containers, with one shared memory, durable workflows, and human approvals.

```mermaid
flowchart TB
    subgraph IN["Work comes in"]
        direction LR
        S["Slack &amp; Chat"] ~~~ G["GitHub, GitLab<br/>Linear &amp; Jira"] ~~~ E["Email, API<br/>&amp; MCP"] ~~~ T["Schedules &amp;<br/>Webhooks"]
    end

    subgraph ORCH["Orchestrate"]
        direction LR
        LEAD["Lead Agent<br/>plans &amp; delegates"] ~~~ WF["Workflows &amp; Scripts<br/>DAGs &amp; sandboxed code"] ~~~ GATE["Approval Gates<br/>RBAC &amp; human review"]
    end

    subgraph EXEC["Execute &amp; learn"]
        direction LR
        subgraph WORKERS["Workers in Docker"]
            direction TB
            W1["Specialized Workers<br/>13+ harnesses"] ~~~ EXT["Extensions &amp; Tool Hooks"]
        end
        subgraph OS["Shared OS"]
            direction TB
            MEM["Memory, Identity &amp; Skills"] ~~~ COMB["Comb: Files, Sheets &amp; Boards"]
        end
        WORKERS <-->|reads &amp; compounds| OS
    end

    subgraph OUT["Work ships"]
        direction LR
        PR["Pull Requests"] ~~~ ART["Artifacts, Pages &amp; Apps"] ~~~ REPLY["Replies &amp; Reports"]
    end

    IN --> ORCH --> EXEC --> OUT
```

## What you get

- **Lead and worker orchestration**: Priority queues, atomic [task DAGs](https://docs.agent-swarm.dev/docs/concepts/task-lifecycle), event-driven [deferrals](https://docs.agent-swarm.dev/docs/concepts/scheduling), in-place reopen, schema-validated outputs, and [task steering](https://docs.agent-swarm.dev/docs/guides/task-steering).
- **Any harness, any model**: Mix labs in one swarm across [13+ harnesses](https://docs.agent-swarm.dev/docs/guides/harness-configuration) (Claude Code, Claude Managed, Codex, Pi, OpenCode, Cursor, Amp, Grok, DeepSeek `dsh`, `fx`, Antigravity, Mistral Vibe, Devin, and [ACP agents](https://docs.agent-swarm.dev/docs/guides/harness-providers) including Gemini CLI, Copilot CLI, Qwen, Kiro, and Goose), with model profiles and cross-harness fallback groups.
- **Compounding memory and shared files**: Persistent identity, hybrid vector and graph [memory](https://docs.agent-swarm.dev/docs/architecture/memory), nightly [dreaming](https://docs.agent-swarm.dev/docs/guides/dreaming), reusable skills, and [Comb files, sheets, and boards](https://docs.agent-swarm.dev/docs/ui/comb) backed by `agent-fs`.
- **Workflows, scripts, apps, and extensions**: Durable [workflows](https://docs.agent-swarm.dev/docs/concepts/workflows) with `foreach` fan-out and human gates, [schedules](https://docs.agent-swarm.dev/docs/concepts/scheduling), a sandboxed [scripts runtime](https://docs.agent-swarm.dev/docs/guides/scripts-runtime), versioned [Swarm Apps](https://docs.agent-swarm.dev/docs/apps), and TypeScript [extensions](https://docs.agent-swarm.dev/docs/guides/extensions) with native tool hooks, installed from the dashboard marketplace.
- **Team governance and security**: Custom RBAC roles, role-scoped [approval requests](https://docs.agent-swarm.dev/docs/features/team-collaboration) (dashboard, Slack, Telegram), [self-hosted SSO](https://docs.agent-swarm.dev/docs/guides/self-hosted-sso), encrypted secrets, and [OpenTelemetry](https://docs.agent-swarm.dev/docs/guides/observability-opentelemetry) metrics.
- **Dashboard, User MCP, and SDK**: Operate your swarm in [app.agent-swarm.dev](https://app.agent-swarm.dev) (or explore the [live demo](https://demo.agent-swarm.dev)), connect ChatGPT, Claude, Codex, Cursor, or Grok through [User MCP](https://docs.agent-swarm.dev/docs/guides/user-mcp), or call it from code with [`@desplega.ai/agent-swarm-sdk`](./packages/agent-swarm-sdk/README.md).

## Quick Start

### 1. Ask your coding agent (recommended)

Give your coding agent the operator skill, then ask it to install and operate Agent Swarm on your infrastructure:

```bash
npx skills add desplega-ai/agent-swarm
```

<details>
<summary>Or install as a plugin in your harness</summary>

| Harness | Command |
|---|---|
| Claude Code | `/plugin marketplace add desplega-ai/agent-swarm` then `/plugin install agent-swarm@agent-swarm` |
| Codex | `codex plugin marketplace add desplega-ai/agent-swarm && codex plugin add agent-swarm@agent-swarm` |
| Cursor (now Grok Build) | `/add-plugin desplega-ai/agent-swarm` |
| Gemini CLI | `gemini extensions install https://github.com/desplega-ai/agent-swarm` |
| Antigravity / Factory Droid | `droid plugin marketplace add https://github.com/desplega-ai/agent-swarm` then `droid plugin install agent-swarm@agent-swarm` |

The Cursor plugin also connects Cursor to your running swarm, so you can send, track, steer and cancel tasks from the editor. After you install it, sign in to agent-swarm.dev when Cursor asks, then link your swarm at [mcp.agent-swarm.dev/connections](https://mcp.agent-swarm.dev/connections?client=cursor). Your swarm needs a public `https://` URL. See [Cursor setup](https://docs.agent-swarm.dev/docs/guides/user-mcp#cursor-and-vs-code).

The plugin's [privacy](https://www.agent-swarm.dev/privacy) and [terms](https://www.agent-swarm.dev/terms) links describe the Agent Swarm website and Cloud service. Self-hosted software stays under the [MIT License](./LICENSE).

</details>

### 2. Run the one-line installer

Requires Docker (plan for at least 4 vCPU, 8 GB RAM, and 40 GB free disk, see [Host requirements](https://docs.agent-swarm.dev/docs/guides/host-requirements)):

```bash
curl -fsSL https://agent-swarm.dev/install.sh | bash
```

Pass `bash -s -- --no-tunnel` to keep the API local.

### 3. Run manually with Docker Compose

```bash
git clone https://github.com/desplega-ai/agent-swarm.git && cd agent-swarm
cp .env.docker.example .env  # Set API_KEY (openssl rand -hex 32) and the credential for your HARNESS_PROVIDER
openssl rand -base64 32 > encryption_key && chmod 600 .env encryption_key
docker compose -f docker-compose.example.yml --env-file .env up -d
```

Open [app.agent-swarm.dev](https://app.agent-swarm.dev) and connect to `http://localhost:3013` with your `API_KEY`. Fresh installs land on `/setup` to guide providers, agents, memory, integrations, and your first task.

**Other deployment options:** [Getting Started](https://docs.agent-swarm.dev/docs/getting-started) · [One-click deploy](https://docs.agent-swarm.dev/docs/guides/one-click-deploy) (Railway, cloud-init VPS, 1-hour E2B trial) · [Kubernetes Helm chart](./charts/agent-swarm/README.md) · [Local development](https://docs.agent-swarm.dev/docs/getting-started#option-c-local-api--docker-workers) · [Deployment guide](https://docs.agent-swarm.dev/docs/guides/deployment).

## Integrations

Slack · GitHub · GitLab · Azure DevOps · Bitbucket · Linear · Jira · AgentMail · WhatsApp (Kapso) · Telegram, Teams, Discord, and Rocket.Chat ([Chat SDK](https://docs.agent-swarm.dev/docs/integrations/chat-sdk)) · Composio · Sentry · Salesforce · Microsoft Graph · Serply. See all [integration guides](https://docs.agent-swarm.dev/docs/integrations).

## Docs and resources

- [Getting Started](https://docs.agent-swarm.dev/docs/getting-started) · [Architecture](https://docs.agent-swarm.dev/docs/architecture/overview) · [Playbooks](https://docs.agent-swarm.dev/docs/playbooks) · [CLI](https://docs.agent-swarm.dev/docs/reference/cli) · [Environment Variables](https://docs.agent-swarm.dev/docs/reference/environment-variables) · [API Reference](https://docs.agent-swarm.dev/docs/api-reference) · [Release Notes](https://docs.agent-swarm.dev/docs/releases)
- [Agent Templates](https://templates.agent-swarm.dev) · [Orchestration Patterns](./docs/orchestration-patterns.md) · [Shared Context](./docs/shared-context-patterns.md) · [Self-Hosting in Production](./docs/self-hosting-production.md) · [TypeScript SDK](./packages/agent-swarm-sdk/README.md) · [Public Ranking](https://agent-swarm.dev/ranking) ([how to opt in](https://docs.agent-swarm.dev/docs/reference/telemetry#public-ranking))
- Help and enterprise support: [contact@desplega.sh](mailto:contact@desplega.sh) · [Discord](https://discord.gg/KZgfyyDVZa)

## Contributing

Read [CONTRIBUTING.md](./CONTRIBUTING.md), fork the repository, create a branch, and open a PR. Discuss ideas on [Discord](https://discord.gg/KZgfyyDVZa).

> Are you an agent? Run `npx skills add desplega-ai/agent-swarm` or read the [operator skill](./skills/agent-swarm/SKILL.md).

## Star History

<picture><source media="(prefers-color-scheme: dark)" srcset="https://api.desplega.agent-swarm.dev/p/e3473addceb348c0bed6cb93bd5aa532" /> <source media="(prefers-color-scheme: light)" srcset="https://api.desplega.agent-swarm.dev/p/4b5cdc17c45e4a63845fb0a71ed9609c" /> <img alt="Star History Chart" src="https://api.desplega.agent-swarm.dev/p/4b5cdc17c45e4a63845fb0a71ed9609c" /></picture>

## License

[MIT](./LICENSE) · 2025-2026 [Desplega Labs](https://desplega.sh)
