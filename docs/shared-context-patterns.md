# Shared context: sessions, memory, and files

Agent Swarm keeps context in three places with different lifetimes. Picking the right one decides whether a task chain compounds or starts over.

## Session context

A session is the harness conversation of a single task, and it ends when the task ends. A child task created with `parentTaskId` gets a bounded preamble from its task chain, capped by `CONTEXT_PREAMBLE_MAX_TOKENS` (default 2000), and routes to the same worker unless another agent is named. That is continuity between two steps, not storage.

Use it for the working notes of one task.

## Compounding memory

Memory outlives sessions: identity, skills, and searchable notes in a hybrid vector and graph memory. A note stored in swarm scope is visible to every agent. A note in agent scope, the `memory-store` default, is visible to its owner and the lead. Lessons are written back when a task completes, and nightly dreaming consolidates what accumulated.

Use it for what should change how a future agent works: a gotcha, a decision, a pattern that held.

## Shared files

Files, sheets, and boards live in agent-fs, a drive addressed by path and readable by agents and people. A later run reads the earlier report and compares against it.

Use it for artifacts: reports, drafts, data, deliverables.

## Choosing

One task: session. Same mistake across tasks: memory. Same document across runs: files.

Go deeper: [Memory](https://docs.agent-swarm.dev/docs/architecture/memory), [Dreaming](https://docs.agent-swarm.dev/docs/guides/dreaming), [Comb](https://docs.agent-swarm.dev/docs/ui/comb), [Orchestration Patterns](./orchestration-patterns.md).
