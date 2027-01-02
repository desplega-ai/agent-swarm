# Changelog

All notable changes to Agent Swarm are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [2.25.6] - 2027-01-02

### Changed
- Worker image: amp 0.0.1798804847-ga458a9, dsh 0.4.1-alpha.2 and qwen-code 0.36.0 (#4741, #4745).
- Docs: the release playbook says that CI cuts the GitHub release when the release PR merges, and TLA+ specs synced with main (#4743).

## [2.25.5] - 2027-01-01

### Changed
- agent-fs pins bumped 0.18.66 -> 0.18.67 (#4729). Other sites can embed shared images, video and audio, and a pending invite ends when its sender stops being an admin.
- Worker image: amp 0.0.1798718440-gc73caf, qwen-code 0.35.1, vibe 3.2.10 and antigravity 1.6.7 (#4721, #4734).
- Dependencies: a patched version of `js-yaml` in the docs site (#4728).
- Docs: who a follow-up task belongs to on GitHub, GitLab, Bitbucket, Azure DevOps and Jira, what a workflow step reuses after a restart, a front page for the TLA+ models (#4722), and TLA+ specs synced with main (#4727).

### Fixed
- Task requester: a follow-up task belongs to the person who sent it. When that person has no linked swarm user, the task has no requester. Before, it took the requester of the earlier task. This covers mentions on GitHub, GitLab, Bitbucket, Azure DevOps and Jira (#4716) and replies in an AgentMail thread (#4714).
- Workflows: after a restart, an interrupted step reuses the approval, reviewed decision or wait that it already saved, so the reviewer does not get a second request (#4724).
- Workflows: when one event matches `wait` nodes in many runs, a slow run no longer makes another run time out (#4726).
- Scripts: under `quickjs`, `Intl` dates and numbers print the same text as under `native`. Some amounts were one cent off (#4719). **When you upgrade:** three option combinations now throw a `RangeError`: `year` and `day` without `month`, `weekday` and `month` alone, and `hour` and `second` without `minute`.
- Azure Boards: HTML entities such as `&#x27;` and `&mdash;` arrive as plain characters in the task text (#4627).
- UI: keyboard focus on a task's answer stays in place when the transcript loads late (#4706).
- CI: the merge queue cancels the runs of groups that it replaced (#4717).

## [2.25.4] - 2026-12-31

### Added
- Scripts: the `quickjs` executor has `crypto.subtle.digest` for SHA-256 (#4707), and `Intl.DateTimeFormat` and `Intl.NumberFormat` for English locales, UTC, and USD, EUR and GBP (#4708).
- Inbox, behind `AS_FF_NEW_INBOX` (off by default):
  - The swarm reads what each finished result needs from you (#4713). Results that ask for something come first, and the rest is one card (#4715). `INBOX_ASK_ENABLED=false` turns this off.
  - A failed run or step leaves the queue by itself when a newer run did the same work (#4680).

### Changed
- Transcription: the default OpenAI model is `gpt-transcribe`, because `whisper-1` shuts down (#4686). **When you upgrade:** if `TRANSCRIPTION_BASE_URL` names your own server and it does not accept `gpt-transcribe`, set `TRANSCRIPTION_MODEL`.
- agent-fs pins bumped 0.18.65 -> 0.18.66. SQL queries keep to their memory and size limits, and agent-fs checks drive membership when it stores a share link.
- Worker image: opencode 2.7.0, dsh 0.4.1-alpha.1, qwen-code 0.35.0, antigravity 1.6.6 and amp 0.0.1798632045-gdea413 (#4701, #4711).
- Dependencies: patched versions of `hono`, `es-toolkit`, `parse5` and `postcss-selector-parser` (#4699).
- Docs: what `crypto.subtle` and `Intl` can do under `quickjs`, and which workflow nodes check their output after a pause.

### Fixed
- Workflows: the `outputSchema` and `validation` of a `wait`, `human-in-the-loop` or `sub-workflow` node are checked before the next node starts (#4691). **When you upgrade:** a run can now fail at such a node, where the check was skipped before.
- Approvals: `POST /api/approval-requests` refuses a request that names a workflow step with 403. Only the workflow engine creates those (#4677).
- Task offers: a worker can use its tools while it reviews an offer and still accept or reject it (#4718), a worker with its own token can start the review (#4697), and an offer goes back to the pool when the review ends with no answer (#4696).
- agent-fs: an `AGENT_FS_API_URL` in the API's deployment environment wins over a stored global row (#4636).
- Repos: a repo that a non-lead agent token creates must have its clone path directly under `/workspace/personal/repos` (#4710).
- Azure DevOps: an `AZURE_DEVOPS_BOT_NAME` saved in the swarm config works for mentions (#4633).
- Chat: task list checkboxes stay in the task text (#4669).
- Worker containers: the entrypoint's root steps use root's own home folder, not the worker's (#4643).
- Inbox: the J and K keys work while the next page of Done loads (#4674).
- CI and tests: the seeded schedules of the E2E database no longer run when a scenario starts (#4712).

## [2.25.3] - 2026-12-30

### Changed
- Worker image: amp 0.0.1798502459-gb9954b, grok 1.0.122, qwen-code 0.34.0 and antigravity 1.6.5 (#4688).
- Docs: how to write bold text in a Slack message, and TLA+ specs synced with main (#4689).

### Fixed
- Slack: the `slack-interaction` skill tells agents to write `**bold**`, so text meant as bold no longer arrives in italics (#4687).

## [2.25.2] - 2026-12-29

### Added
- Inbox, behind `AS_FF_NEW_INBOX` (off by default):
  - Write to the agent from the card of a result or a failed session, with Undo for 5 seconds (#4642). Select a part of the answer to quote it (#4650).
  - A message goes out once, also when the page closes or the connection drops (#4644, #4646).
  - Many questions show as a list with one open at a time (#4673), and the card keeps its place while you write (#4647).

### Changed
- Workflows: `script` nodes now run as the reduced user `nobody`, like other scripts, when the API runs as root with `setpriv`, as in the published images (#4672). **When you upgrade:** if a script needs files of the API user, open the folder to `nobody`, or set `WORKFLOW_SCRIPT_DROP_PRIVILEGES=false` on the API and restart it.
- Install: the Templates Builder makes a random `API_KEY` for each install, and the example Compose files stop with a message when `API_KEY` is not set. The API logs a warning at startup when its key is an example value from the docs (#4671).
- agent-fs pins bumped 0.18.64 -> 0.18.65. A share link now ends when its file is deleted or moved, and shared files stream through the agent-fs server on every storage backend.
- Worker image: amp 0.0.1798459239-g35b8ba and qwen-code 0.33.1 (#4656, #4682).
- Docs: guides for employee expense exceptions (#4684) and partner API changes (#4683), release notes for the week of 2026-12-28 (#4663), TLA+ specs synced with main (#4661), and how budgets affect runtime pools and what a workflow save checks.

### Fixed
- Budgets: a worker skips tasks from a user who is over their budget and takes the next task that is assigned to it (#4660).
- Runtime pools: an agent that is over its budget no longer holds a pool slot that another agent can use (#4658).
- Workflows: saving a workflow refuses a validator config that cannot run, and a failed check names the validator's error (#4662).
- KV: a read that finds an expired key no longer deletes a new value that was written at the same moment (#4667).
- Rocket.Chat: code, links and lone `*` or `~` characters reach the agent unchanged (#4628).
- Kapso: WhatsApp error 131051 (unsupported message type) is no longer reported as an expired session window (#4668).
- UI: on an iPhone, the box that you write in stays in view while the keyboard opens (#4675, #4654).
- Inbox: a result that you marked Done stays in Done when you open its session (#4640), and Done leaves out an item with a message that is not sent (#4649).
- CI and tests: less flaky UI end-to-end tests (#4641, #4645, #4653, #4676) and a stricter E2E coverage check (#4655).

## [2.25.1] - 2026-12-28

### Added
- Approvals: a person sees the approval requests of the sessions that they can read, the requests that are about them, and the requests with no source task. The list leaves out the others, and reading, answering or cancelling one of them returns 403. Agents, and the shared key with no person picked, still see every request (#4631).
- Inbox, behind `AS_FF_NEW_INBOX` (off by default): a card shows up to 2,000 characters of a result instead of 400, and its buttons stay in view while you read (#4630).

### Changed
- Worker image: amp 0.0.1798358444-gba1ebc and dsh 0.4.0-rc.1 (#4622, #4623).
- Docs: who can see an approval request, in the MCP tools, workflows, sessions and self-hosting pages.

### Fixed
- AgentMail: with `AGENTMAIL_SENDER_DOMAIN_FILTER` set, mail whose sender AgentMail could not authenticate no longer reaches an agent, even when its From address is on the list (#4635).
- Inbox: the answer to a message that you write after a pull request merged or closed shows in the queue again (#4629).
- CI and tests: the UI end-to-end tests load the Monaco editor from the installed package instead of a CDN (#4638), the menu test finds its task in a long list (#4632), and the inbox spec is split so the shards take equal time (#4621).

## [2.25.0] - 2026-12-27

### Added
- Sessions: type `@` in the composer to pick a person. When the session owner sends the message, the session is shared with that person, and the composer says so first (#4514). A person named in a session is a chip with a card on hover, focus or tap (#4511).
- Approvals: people can answer approval requests from Discord and Microsoft Teams (#4560).
- Workers: with `WORKER_TOKEN_EXCHANGE=true`, each worker container trades the shared key for its own worker token at start. Off by default (#4498).
- Mistral Vibe: steering messages reach a running task (#4570), and each model offers its own reasoning-effort levels (#4572).
- Links: the swarm records which task made, works on or names a pull request, page, file, app row or web address (#4510, #4512, #4522, #4540). Agents name what their work is about with `about` in `store-progress` and a `links` skill (#4517), and use `link-add`, `link-list` and `link-remove` by hand (#4516).
- Events: the swarm records what happens to linked pull requests and issues from provider webhooks (#4523). Without a webhook it asks the provider every 15 minutes; `VCS_LINK_POLL_MINUTES` changes that, and `0` turns it off (#4528). `OBJECT_EVENTS_RETENTION_DAYS` limits how long the rows stay (#4523).
- OpenTelemetry: a task's trace continues into agent-fs (#4545) and into the shell of most harnesses (#4546).
- Inbox, behind `AS_FF_NEW_INBOX` (off by default): one page with what waits for you.
  - Queue: approvals and agents that wait for credentials (#4543), results to review and problems to retry (#4548), one item per pull request (#4551), people, failed workflows and live updates (#4557).
  - Context: a timeline (#4553), a side panel (#4555), who asks and what a question is about (#4584, #4589), and the sources of a result (#4578).
  - Answers: Discard (#4583), one card for things that need the same answer (#4604), an Undo for each act (#4592), and mute for a workflow that asks too often (#4617).
  - List: a tab for each shelf (#4598), search (#4600, #4593, #4609), Done by day (#4588, #4605), opening things from any tab (#4599), and keys and multi-select (#4587, #4614, #4615).
  - Phone: an app-like layout (#4575), one arrow back (#4612), one bottom bar (#4613), swipe and hold (#4616).
- Full worker image: `bjq` 0.1.2 (experimental) next to `jq`, for large JSON files (#4542).
- Evals: a `link-about` scenario (#4518), and the Lead's extension offer is graded in `docs-suggestion` (#4529).

### Changed
- Worker image: the Claude Code tool hooks start in about 50 ms instead of about 400 ms, from a small bundle (#4547).
- Worker image: claude-code 2.1.358, pi 1.12.0, amp, vibe 3.2.9, agy 1.6.4, qwen-code 0.32.0 and dsh 0.4.0-alpha.3 (#4503, #4532, #4571, #4582, #4594, #4608).
- agent-fs pins: 0.18.57 to 0.18.64 (#4539, #4558, #4567, #4579, #4585, #4611).
- Apps: named queries filter in the database. A filtered query on 84,000 rows takes about 30 ms instead of 2.4 s on Postgres (#4507).
- API: secret scrubbing of large results is much faster (#4515, #4562).
- UI: plainer pages across the dashboard (#4591).
- Dependencies: 33 minor and patch updates (#4457), and patched docs-site packages for three Dependabot alerts (#4535).
- Docs: guides for shared context and for self-hosting in production (#4595), a complete agent-fs backup list (#4569), an extensions skill patch (#4531), and TLA+ specs synced with main (#4533, #4573, #4596).

### Fixed
- Scheduler: a slow workflow no longer delays every other schedule (#4556).
- Schedules: a stale edit no longer re-enables a one-time schedule that already fired (#4527).
- Scripts: the typecheck of a script save no longer blocks the API (#4581).
- Security: environment secrets are redacted whatever their name ends in (#4505), invite tokens are redacted in request logs (#4549), and script-run tokens cannot use the swarm's VCS tokens (#4538).
- Extensions: a script that a legacy extension runs can no longer run app or task actions (#4521).
- Messaging: an unread message beyond the first page stays unread (#4525).
- Runtime pools: an always-on pool moves to a new image without a gap (#4513).
- GitHub: a review request waits a few seconds for a review workflow before it opens a review task (#4590).
- Slack: `*` bullets and lone asterisks no longer turn into italic text (#4520).
- Internal AI: internal `claude -p` calls load no MCP servers (#4564).
- Inbox: a reload keeps an answer that you just gave (#4603), and a fast answer to the next question goes out (#4607).
- UI: session replies show people's names instead of Slack tokens (#4508).
- UI: on an iPhone, the session stays in view while you write (#4610), and a tap that closes a menu presses nothing else (#4618).
- UI: a middle click on a tab no longer pastes into the composer (#4561), and a quick click on a link leaves no preview open (#4563).
- UI: the marketplace keeps the chosen view when you reset the search (#4519) and stops asking for an extension that you deleted (#4586).
- CI and tests: the unit suite no longer inherits a worker's environment (#4504), artifact uploads run one at a time (#4568), and many flaky tests are fixed (#4501, #4502, #4506, #4530, #4534, #4536, #4559, #4566, #4574, #4577, #4580, #4597, #4601, #4606, #4619).

## [2.24.0] - 2026-12-23

### Added
- Extensions: a package can ship HTML and SVG pages with `assets.pages`. Install creates each page for signed-in viewers, and the page can call only its own key-value store (#4493).
- Apps: `PageFrame` takes the page source as `html`, so an app can ship its own page in a closed frame. With `files`, that page can read agent-fs files as the viewer, after the viewer allows each file once per app (#4494, #4497).
- Workers: `agent-swarm worker-token status` shows which credential each worker uses (#4495), and the agent page shows, creates, rotates and revokes the token of a worker (#4499).
- Usage: the Mistral Free plan (#4487).

### Changed
- Models: newer defaults for pi, the Grok Build plan, internal AI, task titles and `raw-llm` nodes when no model is set. Some prices change: internal AI and titles on OpenRouter cost about twice as much per token (#4486).
- API: a start on Postgres is about a second faster, because seed prices are written and compared in batches (#4471). A new SQLite swarm uses less CPU after its first start (#4476).
- Worker image: claude-code 2.1.357, codex 0.180.0, amp, vibe 3.2.8, kiro 3.14.0 and agy 1.6.3 (#4485).
- Docs: TLA+ specs synced with main (#4491).

### Fixed
- Usage: the totals count only Mistral keys on a plan as subscription, not pay-as-you-go keys in the same pool (#4487).
- CLI: `connect` keeps the Claude Code hooks that a project already has (#4475).
- Apps: an app imported with a readable ID, such as `my-board`, gets live updates and presence again. An import with `keepId` refuses an ID with other characters (#4496).
- Pages: a page can show an image from an object URL, which `appContext.fileUrl` returns on storage without presigned URLs (#4494).
- CI and tests: Merge Gate takes about 4 minutes instead of 19 (#4470, #4481, #4482, #4483, #4484), a superseded run stops at once (#4489), and a re-run reads the newest E2E results (#4490). Two flaky tests no longer fail merge groups (#4466, #4477).

## [2.23.0] - 2026-12-23

### Added
- Giveaway: the extension marketplace is on for every swarm, and every role can browse it; set `AS_FF_MARKETPLACE` to `false` to turn it off (#4461). It is one list with an "Open app" button (#4423), shows and installs extensions of the remote registry (#4388) with their icon and cover (#4444), and opens their scripts, prompts and apps before the install (#4454).
- Giveaway: after an install, the extension page shows the next step, and you can uninstall the extension from the same page (#4464). The setup instructions fold into one row (#4467).
- Giveaway: Open Oncall is listed as a coming app (#4463), next to the other coming apps that take an email for the launch (#4440). The banner leads with the Giveaway (#4429) and takes an email for new extensions (#4436).
- Apps: an app can have a readable title, which the dashboard shows instead of the app name (#4462).
- Extensions: a one-time setup at the first enable, as a task for the Lead (#4428), a script (#4441) or both. The setup shows before the enable (#4447), and the person who enabled the extension gets a message when it needs an approval (#4450).
- Extensions: agents find extensions with the `extension-search` tool (#4387), and the Lead prompt lists the installed ones (#4414).
- Extensions: the Lead gets a repair task when an extension breaks while it runs (#4453) or when its first upgrade is held (#4433).
- Extensions: with RBAC on, the operator key can act as the admin picked in the dashboard (#4416), and extensions from before v2.22.0 keep their script credentials after the upgrade (#4448).
- Extensions: behind `BUILTIN_EXTENSIONS_INSTALL` (off by default), a report of what an adoption of the built-in content would change (#4425), and the adoption itself (#4434).
- Grok: `grok` workers run on a Grok Build subscription with a dashboard sign-in (#4392).
- Keys: plan usage for Grok Build and Mistral Vibe (#4445).
- Mistral Vibe: token usage, run costs from Mistral's rates, and a model picker (#4435).
- Dreaming: a `weekly-dreaming` workflow, off by default (#4411).
- Workflows: `WORKFLOW_SCRIPT_DROP_PRIVILEGES` runs script steps with the same reduced user as other scripts, off by default (#4431).
- Telemetry: events for extension installs, state changes and opened apps (#4424).

### Changed
- Defaults: `CLAUDE_TRANSPORT` is `sdk`, `SLACK_THREAD_STEERING_MODE` is `steer` and `RUNNER_PREP_CONCURRENCY` is `4`; a value that you set stays (#4417).
- Models: the remaining Claude tier defaults move to Opus 5.6, Sonnet 5.6 and Fable 5.2 (#4413), and the default DeepSeek model is `deepseek-v4.1-flash-1214` (#4391).
- Extensions: the first upgrade of an older self-made extension stays staged for admins too when no grant matches one of its calls (#4433).
- UI: one Sessions view, without the Legacy switcher (#4422). Long sessions open at once, newest turns first (#4421).
- Worker image: claude-code 2.1.355, amp and qwen-code (#4402); pi 1.11.0, opencode 2.6.7 and agy 1.6.2 (#4437).
- Evals: a `claude-fable-5.2` config, also in the `claude-family` preset (#4469).
- Dev dependencies: konsistent 1.0.0-beta.15 (#4458).
- Docs and skills: which setup scripts can use secrets (#4456), TLA+ specs synced with main (#4410), code-quality seed patch (#4399).

### Fixed
- Antigravity: a Google Workspace account keeps its business plan at sign-in (#4459).
- Workflows: an agent-task result is validated before the next step runs (#4404), and a linear run fails when a mandatory check stops its only branch (#4406).
- Slack: the reply gate no longer drops a real question in a 1:1 DM (#4415).
- UI: Claude models stay selectable with an Anthropic gateway or a worker-ready cloud route (#4432), Desplega Labs extensions show their logo (#4449), and a personal-token sign-in shows the saved avatar (#4438).
- Heartbeat: an agent that is `offline` or `waiting_for_credentials` keeps that status when a stale task is remediated (#4408).
- Tasks: a worker that cannot start a REST-offered task returns it to the pool (#4401).
- Citations: markers inside code spans and fences are ignored (#4400).
- GitHub: a review request is skipped when a review run already covers the head (#4397).
- Extensions: `---` inside a skill name or description no longer cuts the frontmatter short (#4398).
- Mistral Vibe: telemetry and Sentry crash reports are off (#4412).
- Task titles: `openai/gpt-5-nano` is no longer a fallback (#4409).
- Scripts: the memory-eval report counts every follow-up task and fails on a failed query (#4407).
- Evals: the Turso replica stays on a volume across redeploys (#4460).
- CI and tests: fewer random failures in the E2E contract, dashboard and events tests (#4394, #4418, #4419, #4420, #4427, #4439, #4452, #4455).

## [2.22.0] - 2026-12-22

### Added
- Extensions: a new install runs as its own principal with only the runtime operations an admin granted, and a legacy install can be upgraded to it (#4311). An admin's install or activation grants what the code uses (#4326), and the extension page shows and grants those operations (#4331). An upgrade keeps the grants the extension already has, so only a new operation waits for an admin (#4386).
- Extensions: a package can ship agent profiles (#4327), Swarm Apps (#4336), schedules that start a task or a workflow, `requires` and `placeholders` (#4328), or no hooks at all (#4332).
- Extensions: grantable runtime operations for tasks, workflow reads and scripts (#4334), starting and retrying their own workflow runs (#4353), the data of their own apps (#4361), their own memories (#4366), chat and human input (#4378), and full task content in hooks (`task-content-read`, #4379).
- Extensions: tasks from a package schedule or workflow (#4349) and scripts of managed apps (#4354) run as the extension, under one script run limit per installation (#4348).
- Extensions: an admin can install from a remote registry (`EXTENSION_REGISTRY_URL`, #4384), with a published registry contract (#4364), listing and search JSON schemas (#4372), and listing files with a catalog detail route (#4382).
- Extensions: groundwork for built-in extensions: groups and an in-memory catalog (#4373), install source and policy (#4362, #4374), reserved names and write guards (#4375), and built-in code that runs as the server (#4390).
- UI: a marketplace for built-in extensions behind `AS_FF_MARKETPLACE` (#4376); lists and detail pages show extension-managed assets with locked fields and a Detach action (#4312).
- Harness: Mistral Vibe workers with `HARNESS_PROVIDER=vibe` (#4360), and a pooled `MISTRAL_API_KEY` with a key probe and Vibe spend caps (#4356).
- Cursor plugin: connects Cursor to a swarm through the hosted connector (#4385).

### Changed
- agent-fs pins bumped 0.18.55 -> 0.18.57 (0.18.56 in #4338).
- Bun 1.5.0 (#4351).
- Models: Opus 5.6, Sonnet 5.6 and DeepSeek V4.1 Flash 1214 are in the model catalog, and the claude-managed regular and smart tiers move to 5.6 (#4370).
- Extensions: an install that changes nothing skips its checks and writes (#4383); docs, tools and the registry contract say "extension" instead of "package" or "bundle" (#4377).
- Apps: every app definition write goes through one resource operation (#4333).
- Worker image: claude-code 2.1.354, pi 1.10.0, anthropic sdk and amp (#4371); opencode, amp and qwen-code (#4316, #4341); amp (#4355).
- Evals: benchmark 1.0 published from the 2026-12-20 weekly run (#4317).
- Skills: UI PRs require a desktop and mobile browser smoke test (#4358).
- Docs: Antigravity Workspace permission preset (#4381), release notes for the week of 2026-12-21 (#4337), TLA+ specs synced with main (#4315, #4340).

### Fixed
- Extensions: follow-ups from the principal and install-consent reviews (#4330); retries and follow-ups keep the extension creator, and the UI shows it (#4350); workflows that run as the extension refuse inline script nodes (#4352); existing extension code that uses the task hook types still installs (#4389).
- Workflows: app row writes report the extension origin (#4369), and the agent of a workflow run can cancel the run's approval requests (#4367).
- Apps: `app-upsert` and `app-patch` declare the `app.manage` permission they already enforce (#4359).
- Schedules: the next run is restored when a pause races an enable (#4343).
- Tasks: claiming an unassigned task sets `acceptedAt` (#4325).
- GitHub: a review request is skipped when a live review already covers the same head (#4339).
- Linear: PR links with a sub-page and MRs in nested groups are attached (#4346).
- Jira: link URLs and checklist items stay in the issue text (#4347).
- VCS: malformed percent-encoding in a Bitbucket (#4323) or Azure DevOps (#4329) URL returns null instead of throwing.
- UI: the Scripts list shows 30-day run counts from the server (#4324).
- Citations: a refused agent-fs citation names kind `url` as the alternative (#4318).
- CI and tests: `bun install` retries on a 403 from the npm registry (#4365); the OpenCode admission-timeout fixture (#4319) and the workflow principal tests (#4363) no longer depend on timing or file order.

## [2.21.1] - 2026-12-20

### Added
- Extensions: extension-managed scripts, schedules, workflows and skills are locked against package-field writes (`managed_by_extension`), and the new `extension-asset-detach` tool frees one asset from its extension (#4310).
- OpenCode: native tasks can use an isolated, read-only worker config directory via `OPENCODE_NATIVE_CONFIG_DIR`, `OPENCODE_NATIVE_SKILLS_DIR` and `OPENCODE_NATIVE_SUBAGENT_DEPTH` (#4296).

### Changed
- Resources: skill writes (create, update, delete, files, install, uninstall, remote install and sync) go through one resource operation (#4286).
- Worker image: claude-code, anthropic sdk, fx, grok, kiro, copilot, antigravity and amp (#4306); amp (#4309).
- Docs: TLA+ heartbeat and workflow specs synced with main (#4305).

### Fixed
- Attachments: a `shared-fs` attachment renders as a plain worker-volume path instead of a broken drive link, and `store-progress` refuses an `agent-fs` citation whose path is not in the drive (#4300).
- Chat SDK: `[citation:N]` markers render in Chat SDK answers and replies instead of showing raw (#4308).
- Apps: the app shell sidebar toggle has its own accessible name (#4301).
- Tests: the Slack mode lifecycle boot skips the script catalog seed (#4307).

## [2.21.0] - 2026-12-19

### Added
- Tasks: `send-task` and `POST /api/tasks` accept `status: "backlog"` to create an ownerless task straight into the backlog (#4267).
- Apps: typed action params with a validate filter, `app_actionRun` and `task_actionRun` from scripts, and the built-in `swarm:task.cancel` and `swarm:task.reopen` actions via `task-action-run` (#4268); the app shell sidebar collapses from a header toggle (#4287).
- Extensions: the `@desplega/extensions` contract package (#4269); admin runtime grants and visible permission denials (#4288); extension asset ownership state and merged operator settings (#4298).
- Runtime pools: a pool can select its Kubernetes ServiceAccount (#4156).
- Chat SDK: card Charts and Tables are sent as PNG photos on Telegram (#4234).
- Dreaming: the six audit scripts are seeded and run as workflow nodes before gather (#4282).

### Changed
- Resources: schedule (#4270), workflow (#4283) and script (#4285) writes go through one resource operation each; `src/` uses `@desplega/extensions` instead of local copies (#4284).
- Docs site: search runs in the browser instead of a serverless function (#4293).
- Worker image: claude-code, codex, opencode, cursor, gemini, qwen, goose, kiro, amp and antigravity (#4279); opencode and amp (#4295).
- Skills: vendored ai-toolbox skills synced to v3.3.1 (#4281); code-quality adds a design gate before code (#4277).
- Docs: TLA+ specs synced with main (#4280).

### Fixed
- Tasks: a resumed paused task bumps its `claimEpoch`, so a pre-pause session can no longer write to it (#4299).
- UI: the tasks Status filter lists Backlog and the board keeps its column (#4294).
- Messaging: `read-messages` keeps messages that arrive during the read unread (#4276) and returns the newest mentions when a limit applies (#4274).
- Chat SDK: `CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED=false` also hides the tag on Telegram drafts, and hitl follow-up answers are relayed (#4289).
- Tests: deflaked the memory.rated hook test (#4297) and the app-update UI e2e nav click (#4278).

## [2.20.0] - 2026-12-18

### Added
- Workflows: row and task event triggers, with an origin guard against self-triggering loops (#4260).
- Apps: ref columns with `onDelete`, expand and backlinks (#4258).
- Sessions: a Slack-thread session is auto-shared with its registered posters (#4263).
- Chat SDK: configurable Telegram answer format and reactions (#4262); live Telegram progress drafts in private chats behind `TELEGRAM_NATIVE_STREAMING_ENABLED` (#4261); task card Button actions run on Telegram and other Chat SDK channels (#4232); `request-human-input` cards post in the Telegram thread (#4233).
- UI: boards open zoomed to fit, and ObjectEmbed and Tabs can fill the page height (#4264); "An AI assistant" asks which assistant and what was asked (#4257); the header health dot shows a pending dashboard update (#4252); the task page shows task metadata (#4247); session tabs gain close-others and close-all (#4248).

### Changed
- agent-fs pins bumped 0.18.54 -> 0.18.55.
- Citations: verifications are on by default (`CITATION_VERIFIES_ENABLED=true`) and skip negatives and list headers (#4244).
- Claude: the sub-agent prompt cache TTL defaults to 5m (#4246).
- Sessions: session switches no longer wait on API waterfalls (#4250).
- Worker image: claude-code, qwen, kiro and amp (#4242); opencode, dsh and amp (#4256).
- Dependencies: vulnerable docs-site dependencies bumped (#4245).
- Docs: architecture invariants in REVIEW.md and contributor body sections (#4266); ontology row events plan (#4255); TLA+ specs synced with main (#4243).

### Fixed
- Storage (Postgres): the start fails when a fence poll dies with its lock session (#4265).
- Workflows: sibling validation failures are reported after a leaf retry (#4236).
- Schedules: an unchanged interval keeps the next run (#4238), and a blank cron is rejected when no interval remains (#4240).
- Citations: agents are told to use kind `url` for a web link under a typed kind (#4253).
- Sheets: the xlsx export link uses the dashboard file link (#4254).
- UI: focus stays on the main pane after closing the split from its tab menu (#4249); UI e2e waits for the model picker to close before saving a profile (#4259).

## [2.19.6] - 2026-12-17

### Added
- Tasks: `send-task` and `create-task-plan` accept a caller-supplied `metadata` object; `metadata.nativeAgent` runs a prepared native OpenCode agent, optionally limited by `OPENCODE_ALLOWED_AGENTS`. Resumes and deferred wake-ups inherit the metadata, and `pre.task.create` handlers can modify it (#4231).
- Extensions: a `pre.memory.write` handler can veto deliberate memory writes (#4211), and `post.memory.changed` announces expiry purges and ratings (#4210).
- Workflows: time waits are capped at 50 ms in test mode (#4218).

### Changed
- agent-fs pins bumped 0.18.53 -> 0.18.54.
- Worker image: claude-code, codex, gemini, qwen, kiro and amp (#4220); dsh, copilot, amp and antigravity (#4229).
- CI: the Postgres service image pull retries and falls back to a mirror (#4219).
- Tests: UI tests wait for agent summary reads to settle (#4223) and the Agents rows to draw (#4225).
- Docs: TLA+ heartbeat and workflows specs synced with main (#4222).

### Fixed
- Scripts: hardened EPERM teardown, warm harness stdin is closed, and capabilities are documented (#4230).
- UI: the Agents table paints without waiting on the models snapshot (#4224).

## [2.19.5] - 2026-12-16

### Added
- Extensions: a `pre.schedule.fire` handler can block a schedule before it dispatches (#4209).
- Claude: opt-in dynamic prompt cache TTL per session with `CLAUDE_PROMPT_CACHE_TTL_DYNAMIC`: `5m` when the agent was active in the last 4 minutes, `1h` otherwise (#4123).
- Integrations: SigNoz, so agents can investigate errors and latency (#4196).

### Changed
- agent-fs pins bumped 0.18.52 -> 0.18.53.
- Scripts: smaller connection descriptors and a reused redaction matcher (#4207).
- Worker image: claude-code, anthropic sdk, copilot, qwen, kiro, antigravity, dsh and amp (#4198); copilot, qwen and amp (#4208); agent-browser 0.45.1 (#4204).
- Dependencies: minor-and-patch group, 51 updates (#4214).
- Tests: e2e coverage for `post.schedule.fired` and `post.memory.changed` with a real extension (#4212); UI e2e citation specs wait for a cold first reply (#4216).
- Docs: TLA+ heartbeat spec synced with #3897 (#4203).

### Fixed
- Scripts runtime: quickjs `ctx.fs` reaches a private agent-fs origin set by the operator (#4201).
- Docker: the glab config directory belongs to the worker user again (#4213).
- Workflows: expired timers defer until their steps enter waiting (#4205), and a parallel join waits for intermediate steps (#4167).
- Script runs: a late process start no longer overwrites a pause (#4200).
- Jira: emoji, status and date nodes stay in ADF text (#4194).

## [2.19.4] - 2026-12-15

### Changed
- agent-fs pins bumped 0.18.50 -> 0.18.51 (#4197), then 0.18.51 -> 0.18.52.
- Models: the codex `ultra` tier default moves to `gpt-6.3-astra`; untouched seeded profiles follow (#4189).
- Worker image: amp and qwen-code (#4187).
- Docs: amp `--model` and `--effort` CLI flags documented (#4177); TLA+ heartbeat and workflows specs synced with main (#4188); `kv-get` oversized-entry paging documented.

### Fixed
- KV: `kv-get` paging no longer repeats the same page when one entry exceeds the cap; `view.nextOffset` is `null` and `view.oversized` names the narrower path and the resume offset (#4195).
- opencode: the parent session stays alive while native background descendants finish (#4127), and profile instructions are snapshotted per task, including on paused-task resume (#3897).
- Scripts: `extractScriptSignature` resolves named default function exports (#4182).
- Chat SDK: Rocket.Chat answers stay in their request threads (#4032).
- Azure DevOps: legacy `vs-ssh.visualstudio.com` SSH remotes are parsed (#4193).

## [2.19.3] - 2026-12-14

### Changed
- Worker image: codex, grok and amp (#4171); amp (#4176). pi stays held at 1.9.1 until its test fake supports pi 1.10.0.
- Docs: TLA+ heartbeat spec synced with #4163 (#4172); the amp effort comment corrected (#4178); scripts-only mode guide points `wait-for-task` callers at `await-tasks`.
- Evals: benchmark 1.0 published from the 2026-12-13 weekly run (#4173).

### Fixed
- Tasks: Lead waits on delegated tasks with the bounded `await-tasks` tool (holds up to 25 s, then defers with one settled wake-up) instead of polling `get-task-details` until the loop guard ends the session (#4175).
- Workflows: a queued retry no longer restarts a run that a sibling step already failed (#4169).
- Jira: an empty or bare `@` mention falls back to the accountId (#4183).
- Azure DevOps: hyphenated handles no longer match the bot name in mentions (#4184).

## [2.19.2] - 2026-12-13

### Added
- CLI: `AGENT_SWARM_API_HEADERS` sends extra headers to the swarm API from `codex-login`, `antigravity-login`, `claude-managed-setup`, `worker-token` and `ui-dev`, so they can pass an identity proxy. Failed API reads in `codex-login` and `claude-managed-setup` now stop the command instead of reading as empty (#4149).

### Changed
- agent-fs pins bumped 0.18.49 -> 0.18.50.
- Worker image: claude-code, codex, ACP SDK, cursor, copilot and amp (#4159); qwen, dsh, amp and antigravity (#4161). pi stays at 1.9.1.
- Docs: TLA+ heartbeat and workflows specs synced with main (#4160).

### Fixed
- Schedules: a nonpositive interval or delay is rejected before the schedule is created (#4165).
- Tasks: a single task creation rejects a superseded dependency (#4163).

## [2.19.1] - 2026-12-12

### Added
- Slack: verified checks render inline with one deduped caption line (#4139), with one check per claim across a reply and clickable proofs kept in the caption (#4141).
- Sessions: verification citations render as an inline check (#4136).
- Retention: the hourly sweep prunes dead session tokens through `SESSION_TOKENS_RETENTION_DAYS` (7 days on a new install) (#4135).

### Changed
- agent-fs pins bumped 0.18.48 -> 0.18.49.
- Harnesses: Claude, Codex, pi and OpenCode sessions stop after their task closes (#4118).
- Postgres: agent-row narrow reads on KV, poll, ping and `/me` (#4137); no per-search IDF probes and fewer FTS `ts_rank` branches (#4133); an index for the channel @mention lookup (#4134).
- Prompts: the work-on-task turn prompt stays small (#4121).
- agent-fs: shared provisioning is serialized through a bounded queue (#4124).
- Worker image: pi, codex, cursor, amp, qwen, goose, kiro and anthropic-sdk (#4128); dsh, amp and antigravity (#4151).
- Docs: prompt cache TTL and auto-compact env vars for Claude (#4150); TLA+ heartbeat and workflows specs synced with main (#4129).

### Fixed
- Replies: a warning when a reply links a PR or issue it does not mean (#4147).
- Slack: citations render in mirrored Sessions replies (#4145).
- Costs: a zero turn count is stored as unknown (#4144).
- pi: the session-end handler runs in worker sessions (#4146).
- Dashboard: multiple footer verified checks collapse into one popover (#4140) that opens on touch (#4142) and scrolls for multi-source checks (#4143).
- Scheduler: Lord_Howe crons stay alive across the 30-minute fall-back (#4132).
- Scrubber: a secret straddling a longer prefix-related match is redacted (#4131).
- KV: a string page ends cleanly on a lone high surrogate (#4130).
- Tests: the page-proxy-authed server boot retries when its port is taken (#4157).

## [2.19.0] - 2026-12-11

### Added
- Citations: a citation can set `verifies` to the claim a check proves. Behind `CITATION_VERIFIES_ENABLED` (default off), a completion claiming done, fixed or live work without one is refused once, and verified sources show a check in Sessions and Slack (#4116).
- Import: an npm source that imports a pinned package version (#4103).
- Linear: Agent Sessions are native in Linear Workbench (#4100).
- Extensions: `post.schedule.fired` announces schedule fires (#4089), `post.memory.changed` forwards memory writes (#4091), and `post.jira.issue` forwards Jira issue events (#4079).
- RBAC: the task prompt shows the access roles of a task's people (#4093).
- Antigravity: subscription quota windows are reported from `agy` usage (#4115).
- Dashboard: live PR/MR and issue state on VCS link chips for any provider (#4110), live status icons on swarm link chips (#4117), CI and merge wait icons with PR links in Sessions (#4108), and a full-size preview for embedded markdown images (#4112).
- Telemetry: the daily `org.snapshot` counts sheets and boards (#4098).
- Deployment: the agent-env full-stack bundle (swarm + agent-fs) is documented (#4096).

### Changed
- Tools: smaller per-call tool payloads for Claude agents (#4097), and slimmer `get-task-details` and `send-task` results (#4120).
- Postgres: new indexes, query rewrites and HNSW memory search from the query audit (#4119).
- Slack: old uncarded follow-ups and wakes are no longer re-judged on every render pass (#4099).
- Worker image: claude-code, acp sdk, amp and antigravity (#4109); opencode, anthropic-sdk, amp, fx, qwen and kiro (#4082); pi harness 1.9.0 (#4083).
- Docs: README and release-2 OG images refreshed (#4094); TLA+ heartbeat and workflows specs synced with main (#4084).
- Checks: `check:local` runs the unit-test allowlist check (#4088).

### Fixed
- Follow-ups: the Lead follow-up is kept when a result waits on a person's approval (#4111).
- agent-fs: file links render real ids and guessed links open (#4102); fs routes retry provisioning and local-fs uploads are refused (#4107).
- HTTP: body caps apply to chunked uploads, not only to `Content-Length` (#4086).
- Defer: external-event wait labels are humanized in the UI and Slack (#4104).
- Workflows: installation params render when a run resumes (#4081).
- RBAC: the worker's own-scope secret-read probe is no longer audited (#4092).
- Dashboard: Wrapped no longer shows its header button or auto-opens on swarms whose first task is under a week old (#4095).
- CI: Docker images rebuild cold when the GHCR cache read fails (#4125); the db facade guard test is selected when `db.ts` changes (#4122); the Swarm Cloud image-release callback retries on transient 5xx (#4090).
- Tests: the core-agent-tools e2e scenario seeds an admin keeper (#4105); the migration 112 rebuild fixture runs on an in-memory DB (#4106).

## [2.18.1] - 2026-12-10

### Added
- Extensions: `post.task.skipped`, `post.task.reopened` and `post.task.unassigned` hooks (#4075); `post.workflow.run.finished` fires when a workflow run turns terminal (#4076); Azure DevOps work items are forwarded on `post.vcs.event` (#4063).
- Evals: lead-rule evals run nightly against the live Lead profile (#4065).
- Apps: prompt-box props for Form, text fields and Stack (#4070); dense desktop scale, app-named sidebar shell and framed full screen (#4045).
- Dashboard: target-specific Runs tab and redesigned schedule detail layout (#4066).
- Skills: anti-slop bans and hard values in the taste baseline, with four gate checks (#4068).

### Changed
- Follow-ups: a clean completion creates a lead follow-up only in a conversation, on a schedule, or with `followUpConfig.onCompleted` set; the default prompts drop forced re-runs and mandates (#4053).
- Slack: a deferral posts no message; the wake-up's answer is the first one. Linear and Jira deferrals post no completion comment, and the wake-up posts the answer (#4061).
- Worker image: codex 0.175.0, opencode 2.5.0, cursor, amp, fx, agy, gemini, copilot, qwen and kiro bumped (#4057); amp, copilot and node bumped (#4071).
- Specs: TLA+ heartbeat and workflows specs synced with main (#4060).

### Fixed
- Dashboard: onboarding recovers from a failed first task (#4056); deferrals show a live countdown and a resumed wait folds into the next answer (#4072).
- VCS: scheme-less Bitbucket and Azure Repos URLs parse (#4005).
- Memory: SQLite memories expire on time, not at the next UTC day (#4059).
- Dreaming: the soft skill line cap is ported and bundled skill files are verified (#4069).
- E2E: the Telegram approver gets an admin role (#4077) and waits for the stored card id (#4074); the voice-note STT stub ignores stray requests (#4062).

### Removed
- `SLACK_DEFAULT_TIMEZONE`: it only fed the deferral wake-up time in Slack, which no longer posts (#4061).

## [2.18.0] - 2026-12-09

### Added
- MCP: a lead-only, read-only `user-roles` tool (`catalog`, `user`, `explain`) and a roles skill for the lead (#4049).
- RBAC: new people default to the requester role on fresh installs (#4039).
- Models: a model group task hops to another harness on a provider error when no unsaved work stays behind (#4018).
- Dashboard: pick a model group or profile on schedules and workflow agent-task nodes (#4017).
- Dashboard: compact workflow detail header with a collapsible inspector (#4041); chrome, table, number formatting and settings header polish (#4044); unified Drive comments modal (#4043); Claude transport merged into the Harness dropdown on the agent profile (#4042).
- Extensions: GitHub check runs are forwarded on `post.vcs.event` (#4037).
- Scripts: `pr-review-prep` gathers a PR review's inputs in one call; dreaming itemizes rejected procmem clusters (#4034).
- Skills: content taste rules for pages and apps, plus three taste-gate checks (#4052).
- Examples: threads, authors, resolve and agent replies in the video review tool (#4046).
- Providers: typed `Result` with `withRetry`/`withTimeout` at the harness adapter boundary (#4015).

### Changed
- Worker image: opencode, acp-sdk, anthropic-sdk, amp, grok, qwen, goose, kiro and agy bumped (#4024, #4035).
- Dependencies: 33 minor and patch updates (#4051); `actions/setup-node` bumped (#4050).
- E2E: opt-in fast polling for disposable stacks (#4013).
- Docs: heartbeat spec synced with the test cuts (#4026); `user-roles` added to the MCP tools reference.

### Fixed
- RBAC: user role grants are evaluated inside `can()` (#4036).
- Tasks: a cross-harness group hop can land on a worker of any role (#4038).
- Schedules: enabled recurring schedules keep their next run (#4023).
- `pr-review-prep`: a COMMENTED review counts as a verdict only with a verdict marker (#4040).
- Link previews: quoted `>` in `<meta>`, common HTML entities and non-UTF-8 pages are read correctly (#4019).
- agent-fs: a non-ASCII version message is percent-encoded (#4027).
- GitLab: bot mentions match exactly (#4006).
- Scripts runtime: GraphQL errors throw when `data` is null (#3980).
- Dashboard: the session composer target stays within the session parent chain (#4029).
- CI: shard timings and JUnit uploads no longer fail the gate (#4048).

## [2.17.4] - 2026-12-08

### Added
- Dashboard: choosing "Other" in the Home card or the feedback popup asks "Where?" (optional, 120 characters), stored in `SWARM_ORG_ACQUISITION_DETAIL` like the setup step (#4010).

### Changed
- Worker image: amp and antigravity bumped (#4000); amp, gemini and copilot bumped (#4016).
- Docs site: dompurify pinned to 3.5.0 to clear two Dependabot alerts (#4004).
- Specs: TLA+ heartbeat and workflows specs synced with main (#4001).
- Tests: about 7,600 low-value unit and evals tests removed (test cuts 1-5); symbols only those tests used are no longer exported (#4007, #4008, #4009, #4011, #4012, #4014).

### Fixed
- Dashboard e2e: T13 waits for the composer's focus before opening the palette (#3999).

## [2.17.3] - 2026-12-07

### Added
- Chat SDK: Telegram approval cards with inline buttons, answered through the same approval path as Slack (#3208).
- Dashboard: model groups editor in Settings > Models (create, reorder, edit, reset, delete); group writes are admin-only (#3961).
- Dreaming: a `procmem` node feeds the week's measured tool-call clusters into the scriptify lane (#3992).
- Usage: Google AI Ultra 5x and Gemini Enterprise plans for Antigravity (#3975).
- Skills: taste baseline for pages and apps, plus a browser gate before handoff (#3968).
- Telemetry: hourly `org.activity` rollup of script runs, HITL requests and workflow steps (#3661).

### Changed
- API: coalesced worker reads, skipped no-op writes, gzipped JSON, cached preflights and static assets (#3991).
- Database: the session list reads slim task columns and the Slack thread tree batches agent names (#3993).
- Dashboard: no app-wide 10 s poll; only live views poll, and idle tabs stop re-fetching large Page bodies (#3995).
- Scripts runtime: `SWARM_SCRIPT_WARM_DEPTH` sets the `native` executor's warm harness pool depth (default 3, `0` disables) (#3988).
- Worker image: pi and amp bumped (#3973); amp and qwen bumped (#3979).
- Tests: faster, isolated local unit runs, route statement and byte budgets, and 2,624 low-value dashboard unit tests removed (#3988, #3994, #3996).

### Fixed
- Dashboard: follows role changes in an open tab, Debug is admin-only, and role specs cover the flows (#3911).
- Dashboard: Swarm Wrapped is disabled in demo mode (#3989).
- Antigravity: OAuth subject shown in usage, model mismatch guarded, harness reconciled before spawn (#3969).
- GitLab: active tasks are scoped to the issue or merge request (#3983).
- Telemetry: every trigger-cancelled approval is counted and the ticker starts at runtime (#3661).
- Tests: bare filename filters locked and the pre-push selector made Bash 3.2-safe (#3990).

## [2.17.2] - 2026-12-06

### Added
- Tasks: atomic batch DAG task creation. `POST /api/tasks/batch` and the `create-task-plan` MCP tool create 1-50 dependent tasks in one transaction, with symbolic plan keys, cycle validation and plan-level idempotency (#3952).
- Tasks: `task-action` `reopen` moves a failed non-workflow task back to `pending` or `unassigned` in place, and `onDependencyFailed: "hold"` keeps a dependent task open so a reopened dependency can still unblock it (#3951).
- Harnesses: `antigravity`, a native adapter for Google Antigravity's `agy` CLI, with OAuth or CLI auth (`antigravity-login`) and dashboard setup (#3948).
- Chat SDK: Rocket.Chat requests get lifecycle reactions as acknowledgements (#3949).

### Changed
- Worker image: agent-fs pins bumped 0.18.46 -> 0.18.47 (#3965), then 0.18.47 -> 0.18.48 (Dockerfile, compose files, Helm chart, onboarding, docs).
- Worker image: claude-code, opencode, cursor, amp, copilot and grok bumped (#3958); dsh and amp bumped (#3962).
- Skills: vendored ai-toolbox skills synced to desplega v3.3.0 (#3953).

### Fixed
- Tasks: `dependsOn` is enforced across pool claiming, routing, creation and `readyOnly` SQL pagination, and `task-action` can accept or reject reviewing offers (#3950).
- Tasks: a fast reopen clears stale active sessions, stale claim epochs are rejected (`store-progress` `claimEpoch`), and batch plans accept `onDependencyFailed` (#3964).
- Workflows: a task step resumes only when its bound task row is already in the matching terminal status (#3955).
- Seed scripts: schedule-health counts runs from the database instead of reporting zero for every schedule (#3959).
- Dashboard: Streamdown popup close buttons stay clear of headers (#3960).
- Tests: the Claude keepalive and UI link-preview tests wait for their conditions instead of racing (#3963, #3966).

## [2.17.1] - 2026-12-05

### Changed
- Worker image: agent-fs pins bumped 0.18.45 -> 0.18.46 (Dockerfile, compose files, Helm chart, onboarding, docs).
- Worker image: amp bumped to 0.0.1796389827-ge331e4 (#3946).
- Repository: contributor instructions trimmed and repository rules enforced by new checks (`check:test-ports`, `check:business-use`, boot-transaction and API-key-boundary checks) (#3944).

### Fixed
- Amp: ultra mode runs and is priced on Claude Fable 5.2 (#3947).
- Storage: statements after an aborted transaction are rejected (#3940).
- CI: the test-timings download retries once on a runner network error (#3954); the page-guest-session test retries its server boot when another server owns its port (#3945).

## [2.17.0] - 2026-12-04

### Added
- Dashboard: Swarm Wrapped, a year in review of the swarm and of each person, with a receipt and profile card to share. It shows for people who may run `db-query`, from the header from December 1 to January 7 and under Settings > Fun stuff all year. On PostgreSQL it needs `DATABASE_QUERY_URL` (#3941).
- Dashboard: TV mode for the activity view at `/activity/tv`, a full-screen wall display with controls that fade (#3938, #3939).
- Workflows: each `swarm-script` step records a `script_runs` row, and `GET /api/script-runs` and `list-script-runs` take `source=workflow|direct` (#3925).
- Helm chart: pool pods run under their own ServiceAccount (`poolServiceAccount`), so workload identity annotations for the API or agent-fs no longer reach workers (#3926).

### Changed
- Worker image: claude-code, codex, opencode, cursor, amp, copilot, qwen and kiro bumped (#3935).
- Docs: TLA+ specs synced with main (#3934); seeded skill patches for code-quality and apps (#3933).

### Fixed
- Memory: tasks from untrusted senders (external or unknown Slack senders, unresolved email or chat senders) no longer store completion memory (#3936).
- Slack: channel discovery reads every page of the channel list (#3921).
- Metrics: updates on PostgreSQL keep the metric definition (#3930).
- Release: the MCP Registry publish waits until npm lists the version (#3932).

## [2.16.7] - 2026-12-04

### Added
- Extensions: `pre.credential.select` hook filters and reorders the pooled keys a worker may draw (#3927).
- Approvals: `allowOther` on single-select and multi-select questions adds an Other choice with a free-text answer, in the dashboard and on Slack cards (#3919).
- Workflows: `OPENAI_DECISIONS_BASE_URL` points OpenAI Decisions requests at a custom https gateway (#3904).
- Onboarding: an optional "Found us" setup step and Home card store `SWARM_ORG_ACQUISITION_SOURCE` (#3928).

### Changed
- agent-fs pins bumped 0.18.44 -> 0.18.45.
- Worker image: Bun comes from the pinned image and the NodeSource apt source is added directly (#3909); claude-code, grok, qwen, amp and the ACP SDK bumped (#3916, #3923).
- Dependencies: vulnerable docs-site dependencies bumped (#3918).
- Docs: TLA+ specs synced with main (#3915); the Kubernetes guide notes that workers drop API-only keys.

### Fixed
- Worker: the entrypoint unsets API-only keys (`SECRETS_ENCRYPTION_KEY`, integration signing secrets) shared through one Secret or env file (#3922); worker-owned dirs stay off the entrypoint's root PATH (#3917).
- RBAC: the last active admin cannot be suspended or deleted, role writes re-check access inside the write, open realtime sockets re-check access on role changes, and every route is swept by role (#3907).
- agent-fs proxy: public pages default to a sandbox CSP and `nosniff` (#3929).
- Workflows: wait filters tell arrays from objects (#3914).

## [2.16.6] - 2026-12-03

### Changed
- RBAC: writing an agent setup script, a repo's `url`, `clonePath` or `hooks`, and extensions now needs an admin-only verb (`agent.setup-script.write`, `repo.exec-config.write`); migration 406 drops these code-running verbs from stored custom roles (#3884).
- Worker image: the bun install cache lives on the workspace volume (`BUN_INSTALL_CACHE_DIR=/workspace/personal/.bun-cache`) so worktrees hardlink `node_modules` (#3896); root npm installs skip dependency lifecycle scripts (#3905); claude-code, codex, claude-managed, gemini, grok, qwen, kiro, amp and copilot bumped (#3891, #3898).
- Docs: production sizing guidance for `RUNNER_PREP_CONCURRENCY` (#3885, #3903); TLA+ specs synced with main (#3890); seeded skill patches (#3888).

### Fixed
- Scheduler: manual one-time runs are claimed before dispatch (#3893).
- Workflows: a failed schedule binding no longer affects the others (#3872); retry validation resolves input aliases (#3895).
- MCP proxy: API-owned config rows stay out of MCP header resolution (#3847).
- UI: retrying a task keeps the model selection intent (#3826); person detail stays out of the persisted query cache (#3901); a cold dev start gets its own Vite optimizer cache (#3908).

## [2.16.5] - 2026-12-02

### Added
- Runner: `RUNNER_PREP_CONCURRENCY` (default `1`) lets a worker prepare several claimed tasks in parallel before their sessions start (#3867).
- RBAC: workflow approvals match RBAC roles, and the profile title replaces the profile role; new `rbac match-titles [--apply]` CLI command (#3843). The dashboard shows each role only the pages it lists (#3850), and the people page shows the title (#3873).
- UI: Settings > Models page with model profile editing (#3817).
- Telemetry: hourly `org.activity` rollup of script runs, HITL requests and workflow steps (#3659).
- Extensions: `slack-agent-router` template (#3866).

### Changed
- agent-fs pins bumped 0.18.43 -> 0.18.44.
- Worker image: claude-code, claude-managed, cursor, amp, grok, kiro and copilot bumped (#3854, #3870); the glab package is verified against a pinned SHA-256 (#3852).
- Dependencies: 38 minor and patch updates (#3877).
- Docs: Portless prerequisite for the HTTP inspector (#3861); TLA+ specs synced with main (#3855).

### Fixed
- Config: API-owned keys are hidden from config by-id reads and the config MCP tools (#3845).
- MCP OAuth: `offline_access` is requested by default and the dashboard can pick scopes (#3860).
- Workflows: a step whose checkpoint throws settles instead of re-running every sweep (#3851); fan-out survives a portless retry (#3857); the predicate deadline starts after sandbox setup (#3878).
- Schedules: pending one-time deadlines survive a pause (#3871).
- Poll: workers keep claiming pool work after a requester hits their budget (#3859).
- Models: the catalog refresh writes multi-row INSERTs (#3863).
- Amp: Amp's own error is kept when stdin breaks on a dying process (#3876).
- UI: `.html` attachments are allowed in the session composer (#3875); Slack code stays inside its thread message in Sessions prompts (#3874).
- CI and tests: Postgres client downloads retry (#3862); flaky UI e2e, migration fixture and orphan-PID tests fixed (#3864, #3865, #3886).

## [2.16.4] - 2026-12-01

### Added
- RBAC: custom roles with per-area levels and a page list, plus a configurable default role for new users (`RBAC_DEFAULT_ROLE`) (#3818); the dashboard gets a Roles page and a role select on People and in invites (#3842).
- Models: model profile and group reads (REST and `list-model-profiles`) report seed status and defaults (#3816).

### Changed
- agent-fs pins bumped 0.18.42 -> 0.18.43.
- Worker image: Docker layers reordered so small changes rebuild less (#3836); opencode, amp and qwen bumped (#3824, #3837).
- Docs: TLA+ specs synced with main (#3823).

### Fixed
- Security: agent-token key-status reports are accepted only for pools the agent holds (#3840); agent-token session writes are scoped to the caller in SQL (#3820); the task owner check covers task files and follow-ups (#3819); realtime sockets close when their user token is revoked (#3833); `AGENT_SWARM_API_KEY` stays out of `swarm_config` like `API_KEY` (#3844).
- RBAC: viewers can open apps and requesters can use them (#3835).
- HTTP: keep-alive sockets close so the API exits on SIGTERM (#3839); the task list route bounds `limit` and `offset` (#3825).
- Sessions: threads started by the Lead show up (#3838); Slack renders Sessions follow-up replies as markdown so tables show (#3846).
- ACP: proxy variables are forwarded to OpenCode and Gemini CLI (#3829).
- UI: the composer mention list is wider and tells similar rows apart (#3831).

## [2.16.3] - 2026-11-30

### Added
- Authz: optional `RESTRICT_WORKER_WRITES` setting (default off) stops non-lead workers from writing workflows, schedules, other agents' memory and skills they do not own; workers keep their own deferrals (#3802).

### Changed
- agent-fs pins bumped 0.18.41 -> 0.18.42 (#3798).
- Worker image: amp and kiro bumped (#3791, #3804).
- Performance: unedited `app-sync-run` schedules run in-process instead of a sandbox subprocess (#3806); app-sync builds script credentials once per call (#3788); Slack renders drop three repeated statements per pass (#3809) and the watcher reconciles every third tick (#3811).
- Models: untouched tier seeds move with the tier map, and the codex and claude-managed tiers are bumped (#3784).
- Docs: PR timeline app playbook (#3810); heartbeat spec synced (#3792); benchmark 1.0 published from the weekly eval run (#3793); unused HTTP route handler types removed (#3787).

### Fixed
- Security: config reloads require config write permission (#3796); agent-token budget writes require `budget.write` (#3794); agent-token active-session writes stay on the caller's own rows (#3790).
- Session costs: `POST /api/session-costs` rejects a negative `totalCostUsd` (#3785).
- Pretty print: snake_case `is_error` results are labelled as errors (#3807).
- UI: dashboard motion follows the motion rules (#3805).
- Tests and e2e: the nightly contract job always leaves a result (#3799); shard-5 Postgres races in skill-install and Linear authorize are gone (#3808); the board canvas gets 15 s on a cold load (#3813); the 740px sidebar motion is pinned in a browser test (#3812); the orphan test's child writes its own PID (#3795).

## [2.16.2] - 2026-11-29

### Added
- Lead: when a person repeats the same kind of ask, Lead offers a workflow in its reply; new `integration-status` MCP tool, and `create-workflow` accepts `requires` and `enabled: false` drafts (#3765).

### Changed
- agent-fs pins bumped 0.18.40 -> 0.18.41.
- Worker image: pi, amp, kiro, qwen and dsh bumped (#3775, #3777).
- Performance: each background Slack render pass gets its own request memo scope (#3779).
- CI: Slack Visuals images publish to agent-fs share links (#3762); heartbeat spec synced with main (#3774).

### Fixed
- MCP: Claude Code agent sessions preload the core swarm tools when `TASK_TOOL_PRELOAD_ENABLED` is on (#3776).
- Skills: remote SKILL.md reads use the server's GitHub token, so private-repo installs and syncs work (#3771).
- Runner: registry templates are validated, and `TEMPLATE_SHA256` pins the exact template body (#3769).
- Script runs: durable runs use their own agent token (#3770) and per-run harness routes bind to the run's agent (#3773).
- Scripts: `ctx.fs` and `ctx.sh` calls run one at a time (#3780); quickjs caps the argument bytes held by pending host calls (#3781) and parses a host call's arguments only after a slot admits it (#3782); the upsert typecheck stays off host files (#3763).
- Slack: an answered wake-up no longer re-removes reactions (#3767).
- UI dev: copied app scripts run in the quickjs sandbox in local mode (#3761).
- Tests and e2e: the gitleaks and retention-defaults tests no longer share a port (#3778); the PostgreSQL agent-registration budget is refreshed (#3783); leftover task fixtures retire before harness polling (#3786).

## [2.16.1] - 2026-11-28

### Added
- Apps: export an app as a bundle (`GET /api/apps/{id}/export`) and import it on another swarm (`POST /api/apps/import`) (#3748); an app chat with no agent-fs key shows the connect steps (#3746).
- CLI: `bun run ui:dev --api local` runs a throwaway loopback API with the app or page copied in, so dev clicks never write to prod (#3759).

### Changed
- Postgres: Postgres 18 is the default in Compose, CI, the worker image and the guides (#3743); CI also tests Postgres 16 (#3757).
- Performance: app sync reconcile batches row patches into one upsert per chunk (#3737); Postgres task readability checks run per page row (#3760); an unchanged agent ping skips the re-read and the `agent_log` row (#3739).
- Worker image: amp, copilot 1.0.117 and qwen 0.28.7 (#3756, #3766).
- Specs and skills: TLA+ heartbeat and workflow specs synced with main (#3754); heartbeat-runbook skill seed patch (#3752).

### Fixed
- Profile sync: an agent editing a stale identity file keeps the DB edits (#3731); test workers keep their profile mirrors under `SWARM_WORKSPACE_DIR` (#3751).
- Tasks: agent-fs attachments verify only with the agent's own agent-scoped `AGENT_FS_API_KEY` (#3745).
- Security: Codex refresh-lock routes accept only pool slot keys (#3758); the `ext:<name>` identity binds only to extension-role agents (#3744); the chat channel routing KV namespace is reserved (#3755).
- OTel: request-armed timers run outside the request's trace (#3742).
- Tests: the drain test restarts its API when another test takes its port (#3768); the `/pages/:id` UI smoke no longer waits on networkidle (#3764).

## [2.16.0] - 2026-11-27

### Added
- CLI: `agent-swarm ui-dev` opens a swarm app or page in a pre-connected dashboard with no repo checkout (#3724); `bun run ui:dev` does the same from a checkout with Vite (#3710).
- Scripts: per-call idempotency keys for `ctx.swarm` tool calls, so a re-run under the same `idempotencyKey` replays its writes instead of repeating them (#3718); failed tool calls throw a typed `SwarmToolError`, and unknown `ctx.swarm` names suggest the closest tool (#3713).
- Steering: a steering message can carry files (#3715).
- Tasks: `POST /api/tasks` can bind a task to a Slack thread (#3733).
- OTel: swarm state gauges for failed tasks, approvals and the queue (#3732), and Postgres `pg_stat_*` gauges from the API (#3712).
- UI: approval question descriptions play linked videos and show linked images inline (#3738); approval answers stay as a browser draft until submit (#3717); magic link chips with hover previews replace repeated link cards (#3711).
- Docs: SQLite to PostgreSQL migration guide (#3687) and Postgres server settings and cutover checks (#3689).

### Changed
- agent-fs pins bumped 0.18.39 -> 0.18.40 (worker image, chart, compose files, `@desplega.ai/agent-fs-just-bash`).
- Config: eight soaked opt-in settings are on by default: Pace credential selection, rich result cards and their action buttons, the Slack Stop button, Slack answer feedback and additive Slack thread buffering; the worktree reaper and 30-day workflow run retention are new-install defaults only (#3708).
- Performance: batched reads for `GET /api/agents` (#3729), users (#3726), `GET /me` inbox counts (#3705) and Slack thread renders (#3727); multi-row session-log inserts (#3725); stored full-text search for tasks (#3697) and memory (#3692) on Postgres; cheaper Postgres retention, budget, mention and connection reads (#3690); Postgres JIT off on the API pool (#3735).
- Worker image: harness bumps (#3695), amp (#3734), agent-browser 0.45.0 (#3699); `@desplega.ai/slack-mock` 0.8.0 (#3722).
- Specs: TLA+ heartbeat and workflow specs synced with main (#3696).

### Fixed
- Data: `data-query` refuses non-read statements (#3704) and its write guard matches DuckDB's lexer (#3707).
- Slack: one message per ask, with feedback buttons only on the result (#3721); a slow Lead follow-up posts as a new reply so it notifies (#3714).
- Tasks: a Slack `contextKey` on `POST /api/tasks` needs `task.slack.thread.bind` (#3736).
- Scripts: credential-broker responses and failed brokered fetches report the caller's URL (#3700, #3701).
- Defer: "tomorrow" uses local calendar dates (#3728).
- Entrypoint: root boot writes stay inside the worker's own files (#3720).
- UI: the Debug page works on Postgres (#3706); the attachment PDF preview is framed as `application/pdf` (#3693); a drive media file whose stat fails shows its link (#3741); searchable select options show their full label (#3716); the Apps favorite column keeps a fixed width (#3719); the app last-action response panel is removed (#3709).

## [2.15.1] - 2026-11-26

### Added
- Data: `data-query` MCP tool, read-only DuckDB SQL over csv, tsv, parquet, json, ndjson and xlsx files on an agent-fs drive (#3676).
- Apps: `app-patch-node` edits one page or element node with JSON-pointer ops, and `app-get` reads a subtree (`path`) or an outline (#3678); `app-catalog` lists valid components, props and bindings (#3681); `app-action-run` waits on action runs and `app-action-status` reads them (#3658).
- Slack: opt-in 👍/👎 feedback buttons on final outcome cards, `SLACK_FEEDBACK_BUTTONS` (#3670).
- RBAC: scoped user-token verbs for workflow triggers, events and durable script runs (#3654).
- Telemetry: API events report the storage engine (#3684).
- Extensions: handler execution is traced with OpenTelemetry (#3672).

### Changed
- agent-fs pins bumped 0.18.38 -> 0.18.39 (worker image, chart, compose files, `@desplega.ai/agent-fs-just-bash`).
- Performance: `getTaskById` and `getAgentById` are memoized per HTTP request (#3679), Slack activation reads are cached (#3677), a script run loads the connection catalog once (#3680), and app row KV writes are batched into multi-row statements (#3682).
- Worker harness bumps: claude-code, anthropic sdk, cursor, amp, goose and kiro (#3665), then pi and amp (#3674).
- CI: e2e fails fast on scenario order collisions (#3671) and a nightly PostgreSQL commit budget runs (#3664).
- Specs: heartbeat spec synced with main (#3666).

### Fixed
- KV: reading an app namespace over `/api/kv` requires `app.use` (#3685).
- OTel: `POST /mcp` spans nest under `worker.session` in every harness (#3675).
- Scripts: every run a background script run starts links back to it (#3673).
- db-query: JSON-text string params read as JSON on Postgres (#3683).
- Apps: `$template` reads are validated on ordinary pages (#3650).
- Internal AI: internal LLM calls no longer route to OpenRouter unless opted in (#3669).
- Models: the open-harness smart tier points at Kimi K3.1 Pro, and cursor smol is refreshed (#3668).
- Seed: seeded schedule prompts keep updating after an operator toggle (#3652).
- API: ping serialization conflicts return a retryable response (#3657).
- UI: the task list shows the recorded model (#3686).

## [2.15.0] - 2026-11-25

### Added
- Tasks: an `alert` task source and a `tags` filter on `GET /api/tasks` (#3653).
- Apps: realtime row refresh and page presence over the existing socket (#3632), a `LogStream` log tail component (#3630), a `window.appContext` bridge between an app and its PageFrame pages (#3628), app-wide state with action-fed charts and interval refresh (#3627), and `OnEnter`, comparison expressions, form prefill and fuzzy Select search (#3625).
- Scripts: `ctx.db.dialect` and `ctx.db.query` in script runs (#3642).
- db-copy: `--repair` fixes the rows Postgres refuses (#3619).
- Slack: an opt-in native Stop button for running asks, `SLACK_STOP_BUTTON_ENABLED` (#3613), and a quiet Lead threads setting, `SLACK_RENDER_V2_QUIET_LEAD_THREADS` (#3588).
- Onboarding QA: run the stack on a git ref with overlays, plus a stress pack (#3603).
- Docs: warranty claim evidence review guide (#3634) and a Café Helmcode talk deck on memory and dreaming (#3639).

### Changed
- agent-fs pins bumped 0.18.37 -> 0.18.38 (worker image, chart, compose files, `@desplega.ai/agent-fs-just-bash`).
- Apps: a bulk row request writes in one transaction (#3655).
- Dependencies: the minor-and-patch group (#3644), agent-browser 0.44.0 (#3618), and worker harness bumps for amp, copilot and acp sdk (#3643) and claude-code, codex, amp, gemini and anthropic-sdk (#3615).
- CI: e2e clones a migrated Postgres template and runs six contract shards (#3648); nightly coverage skips storage-postgres tests (#3612).
- Specs: TLA+ specs synced with main for heartbeat and workflows (#3620).

### Fixed
- Slack: a Lead follow-up card posts when the ask is on the dispatch edge (#3636), and the thread header says stopped when the work was cancelled (#3616).
- Codex: task `outputSchema` is enforced natively, with one reprompt on a missing result (#3595).
- Codex OAuth: a worker persists a slot it refreshed under the lock (#3635).
- pi: the configured model is honored at session startup (#3609).
- Docker: db-copy runs from the API image without booting the API (#3589).
- Schedules: next run times are stored as UTC instants (#3367).
- Scripts: report cutoffs use ISO timestamps (#3438), inline scratch autosave is concurrency-safe (#3608), and the delete and types routes decode the script name (#3623).
- Seed: seeded SQL runs on both SQLite and Postgres (#3629).
- VCS: task PR providers are detected from remote hosts (#3577).
- UI: markdown tables grow to full height again (#3647), and page bodies are no longer persisted, so an API update shows on reload (#3638).
- E2E: wait for the API running line before stopping cli-api (#3649), skip Postgres legs when `E2E_POSTGRES_URL` is unset (#3621), pick the SUT API port below the ephemeral range (#3624), and do not call a transient state exclusion stale (#3614).

## [2.14.5] - 2026-11-24

### Added
- Storage: Postgres as a second storage engine, with a Postgres deployment guide (#3562).
- Workflows: GitHub and Jira event triggers (#3600).
- Slack: listed bots can start `slack.message` workflows (#3598).
- OpenTelemetry: database statement metrics and spans through the StatementObserver (#3585).
- UI: a chromeless mode for the Pages viewer (#3568).

### Changed
- Dependencies: opencode and amp (#3581) and amp (#3574) worker harness bumps.
- Storage: a token's `lastUsedAt` is written at most once a minute (#3596).
- Docs: `OTEL_METRIC_EXPORT_INTERVAL` is listed in the environment variable reference.

### Fixed
- db-copy: a replicated SQLite database copies, and every refused row is named (#3602).
- Slack: the waiting card is deleted when the wake-up already replied (#3586).
- HTTP: a malformed JSON body gets a 400 (#3601).
- Memory: demotion evidence is read on the engine's search reader (#3594).
- Storage: the API exits when its Postgres connections go dead (#3587).
- Defer: `checks_done` reads authenticate with `GITHUB_TOKEN` when the GitHub App has no installation (#3593).
- VCS: self-managed GitLab remotes are recognized (#3578).
- SQLite storage: relay polls are planned from their pending obligations (#3584).

## [2.14.4] - 2026-11-23

### Added
- Apps: an app `SessionThread` can send files (#3569).
- Pages: page sessions launch as the user picked in the dashboard (#3553).
- Docs: facility energy anomaly review (#3560) and interview scheduling handoff (#3559) guides, plus release notes for the week of 2026-11-23 (#3570).

### Changed
- Dependencies: amp, dsh, qwen (#3566) and amp (#3561) worker harness bumps.
- Performance: timing spans on the app-sync pass and the script run prelude (#3564).
- Evals: benchmark 1.0 published from the weekly run (#3565).

### Fixed
- Slack: the completed card is skipped when the agent already replied in the thread (#3567).
- Scrubber: JSON stays valid when a redaction spans a closing quote (#3563).
- Claude: worker sessions write the transcript the request-settings reader needs (#3557).
- UI: the raw JSON panel shows "No output" when a step has no output (#3555).

## [2.14.3] - 2026-11-22

### Added
- SDK: `@desplega.ai/agent-swarm-sdk`, a typed TypeScript client for the swarm API that sends a task and waits for its result (#3482).
- Integrations: `GITLAB_ALLOWED_SENDERS` and `BITBUCKET_ALLOWED_SENDERS`; GitLab, Bitbucket and Azure DevOps mentions now need a linked swarm user or an allowlisted sender (#3541).
- Examples: a review loop skill for the agent that edits a video (#3544) and a top bar with links and a theme button on the video review page (#3547).

### Changed
- Dependencies: claude-code, anthropic sdk, amp, grok, qwen (#3537) and amp, acp sdk (#3551) worker harness bumps.
- Performance: scripts keep three warm spares per native executor spec (#3548).
- CI: the timings-snapshot artifact hand-off retries once (#3534).
- Docs: Hive Slack themes in the README (#3543), win-loss and onboarding playbook clarifications (#3545, #3546), swarm-scripts skill seed patches (#3535); `.env.example` lists the GitLab variables.

### Fixed
- Azure DevOps: allowlisted actors with no linked user can create tasks (#3556).
- Slack: one live card per ask with honest PR links (#3550); `/agent-swarm-status` applies the sender allowlist (#3536).
- Codex: web search loop checks count completed queries (#3539); reasoning effort is preserved for live catalog models (#3540).
- HTTP: public webhook receivers limit raw-body size (#3538).
- UI: `apps/ui/node_modules` is pruned before the Vercel install (#3542).

## [2.14.2] - 2026-11-21

### Added
- PR bodies: a readable template with before/after evidence on every PR (#3468), template-declared evidence paths and Slack mock frames (#3465).
- Examples: a video review page, swarm bundle and docs guide (#3517), with a share card, logo and visit counts (#3526) and a light theme plus a first-deploy fix (#3527).
- Linear: `LINEAR_URL` and `LINEAR_API_URL` override the web and API bases (defaults unchanged, deployment env only); E2E scenarios cover GitHub and Linear provider flows with emulators (#3519).

### Changed
- agent-fs pins bumped 0.18.35 -> 0.18.36 (#3503) and 0.18.36 -> 0.18.37.
- Dependencies: the minor-and-patch npm group (#3501); pi, amp, goose (#3516) and claude-code, codex, amp, gemini, anthropic sdk (#3493) worker harness bumps; Dependabot ignores majors and groups each ecosystem into one weekly PR (#3483).
- Compose: the MinIO login is read from `.env` and dev MinIO ports bind to loopback (#3504, #3505).
- Performance: app sync pull records are scrubbed with the sweep scrubber (#3506).
- Docs: CLAUDE.md slimmed under the Codex size cap with a size check (#3466); Omnia use-case guides moved under Playbooks > Use cases (#3512); new guides for first-day onboarding readiness (#3508), meeting decision follow-up (#3507), near-miss investigation evidence packets (#3492) and campaign launch review (#3491); win-loss and training evidence review updates (#3490, #3489); TLA+ specs synced (#3495); skill updates (#3488, #3531).

### Fixed
- Security: shared prompt template writes require a lead, operator or user (#3518); RBAC posture declared on every backlogged route (#3515), `POST /api/tasks/{id}/progress` (#3514) and `POST /api/memory/re-embed` (#3502); workflow signal routes refuse extension-bridged event names (#3486); edited script nodes run as the creator only after the creator or a lead saves (#3494).
- API: self-calls from the API (Codex keep-warm, task auto-title, `memory_rate`) use loopback instead of a stored `MCP_BASE_URL` (#3497).
- x402: the signed amount field is selected by protocol version (#3523) and v1 `maxAmountRequired` is read before spending-limit checks (#3521).
- Workflows: a resumed approval step routes on its stored request (#3485).
- Slack: Lead review cards list the reviewed worker's deliverables (#3511); Slack mock frames render emoji inside the worker image (#3524).
- UI: a top-level link asks before switching the dashboard connection (#3529); the connector code goes only to the exact connect page (#3525); fenced code gets the message column width (#3522).
- Scripts: quickjs compat findings report every line they recur on (#3498).
- Tests: UI E2E timing and search fixes (#3500, #3499, #3487); the db-query payload-cap test seeds in one statement (#3496); one E2E scenario trials `@emulators/ai` as the LLM backend (#3513).

## [2.14.1] - 2026-11-20

### Added
- Models: model groups resolve at `send-task`, schedules, workflows and claim, and provider-error fallbacks hop through the group order (#3396).
- Follow-ups: `FOLLOW_UP_GATE_MODE=enforce` lets schedules listed in `FOLLOW_UP_GATE_ENFORCE_SCHEDULE_IDS` skip a follow-up the verifier marks `would_skip`; every other outcome keeps the follow-up (#3479).
- Workflows: code-match nodes and string wait filters run in QuickJS (#3463), limited to config interpolation sources (#3476).
- Slack: `SLACK_REPLY_FOOTER_ENABLED=false` hides the task details footer on replies (#3448).

### Changed
- agent-fs pins bumped 0.18.34 -> 0.18.35.
- Dependencies: non-harness npm deps bumped to versions at least 7 days old (#3475); claude-code, cursor, amp, gemini and kiro worker harness bumps (#3444, #3461); vulnerable docs-site dependencies bumped (#3446); Dependabot runs weekly bun and docs-site npm updates with a 7-day cooldown (#3467).
- Performance: `db-query` skips scrub rules a clean row cannot trigger (#3450).
- Prompts: the merge policy lines separate agent hand-merge from swarm auto-merge (#3435).
- Docs: a user MCP guide for ChatGPT, Claude, Codex, Cursor and Grok (#3449); TLA+ specs synced (#3447); skill seed patches (#3443); playbook link order fix (#3452).

### Fixed
- Security: identity routes without a swarm key require a user or operator principal (#3445); a stored `CLAUDE_BINARY` stays out of the API process env (#3451); `PUT /api/repos/{id}` declares `repo.exec-config.write` (#3477); Docker auto-clone skips paths that start with a dash (#3439).
- Workflows: script nodes are refused when `SCRIPT_EXECUTOR` is quickjs (#3480); system-one-extraction accepts null spans (#3442, #3474).
- Scripts: native args schema extraction is skipped on quickjs deployments (#3436); schedule script arguments must be JSON objects (#3459).
- UI: Sessions show work in time order with Lead follow-up answers (#3434); keyboard access for the phone session tree (#3460) and Kanban card actions (#3407); the selected schedule execution type is shown (#3458).
- Providers: amp names a model on the plugin agent mode instead of `extends` (#3462).
- Worker: Husky install uses the version-appropriate command (#3454).
- Tests: retention-defaults boot retries on a taken port (#3464); Linear outbound tests wait for handlers (#3440); UI e2e waits for the composer and retries `route.fetch` on socket resets (#3437, #3478); the worktree reaper git fixture is scoped (#3453).

## [2.14.0] - 2026-11-19

### Added
- Scripts: durable object scripts. A global script can `export default class X extends DurableObject<State>`, and `script-run` takes `object: { id, method }` to call one object (#3368); the UI lists durable object scripts, their objects and object runs (#3415).
- Apps: star apps and search the Apps list like Pages (#3432); higher definition caps and a per-app script type budget (#3389).
- Sessions: optimistic follow-up send with retry and idempotent task create (#3381); outcome excerpts carry citations (#3388).
- Slack: Sessions replies mirror into Slack as plain agent messages (#3338); a Lead follow-up card merges into the same agent's previous card (#3383); a deferral's wake-up time shows in Slack and the Sessions UI (#3342), in the requester's timezone with `SLACK_DEFAULT_TIMEZONE` as the fallback (#3401).
- Workflows: `WORKFLOW_INPUT_ENV_ALLOWLIST` limits which env vars a `${NAME}` reference may read (#3387).
- Providers: Z.ai Coding Plan (GLM) for pi and opencode (#3317).
- UI: a UI font setting under Settings → Appearance (#3398); agent-fs file review in session and task previews (#3393).

### Changed
- agent-fs pins bumped 0.18.33 -> 0.18.34.
- Dependencies: worker harness bumps (#3362), amp, copilot, dsh and acp sdk (#3420); `@desplega.ai/slack-mock` ^0.6.1 (#3429).
- Entrypoint: MCP config setup moved to Bun (#3167).
- Performance: idle Sessions polling cut and the models.dev snapshot lazy-loaded (#3382); app row lists read the column index (#3391) and parse each date once when sorting (#3421); workflow event subscribers are filtered before definitions load (#3377).
- Pre-push: one pre-push test run at a time per machine (#3373).
- Docs: new review guides (payroll discrepancy, demand forecast accuracy, marketplace fraud alerts, food batch mock recall, business continuity tabletop, AI win-loss, training completion evidence) (#3357-#3361, #3397, #3399, #3400); TLA+ specs synced (#3363); skill seed patches (#3356, #3395); the MCP tools and environment variables references cover durable objects, `SLACK_DEFAULT_TIMEZONE` and `WORKFLOW_INPUT_ENV_ALLOWLIST`.

### Fixed
- Security: secrets are scrubbed and withheld at more egress points (#3341); caller-supplied outbound URLs are resolved and pinned and credentials bound to their host (#3339); Slack sender and trust checks apply on every inbound path (#3347); the Slack bot token goes only to Slack file URLs and downloads stay in their directory (#3345); `slack-upload-file` paths are confined to `/workspace` and the task directory (#3385); config keys are checked before they reach files, the API env or module paths (#3344); unapproved quickjs imports are refused (#3337); the Kapso routing namespace is reserved (#3343).
- API: agent-token identity is bound on script, schedule-run, memory index, task session and re-embed routes (#3346, #3350); admin routes check the route permission for agent-bound tokens (#3340); changing a repo's url, clonePath or hooks needs lead, operator or user (#3413).
- Scripts: scripts and script tools call the API over loopback (#3409); durable runs and schema extraction run as the native sandbox identity (#3351); durable runs are refused under the quickjs executor (#3419); credential bindings resolve from config rows only (#3354); tool-usage arguments are bound as SQL parameters (#3414).
- Workflows: node deadlines apply on automatic retries (#3349); event subscriber startup failures are isolated (#3365).
- Schedules: cron runs recalculate when the timezone changes (#3371); the scheduler stops claiming due occurrences after shutdown (#3375).
- Slack: Lead follow-up cards post in Slack Connect channels unless the flag blocks them (#3405) and are skipped when the Lead replied under another task (#3380).
- Sessions: Lead follow-ups get the session's original ask and last turns (#3379); follow-ups with files show at once and composer focus survives a task end (#3402).
- Costs: codex cache writes are no longer billed twice (#3386).
- Memory: a stored embedding base URL is checked before memory embeds (#3412).
- Onboard: generated images are pinned to the CLI release (#3408); hooks read the worker MCP config first and the embeddings probe is guarded (#3384).
- UI: keyboard selection of workflow steps (#3406); URL and header values are quoted in generated shell commands (#3411).
- Tests: UI e2e and unit test flakes fixed (#3355, #3372, #3378, #3390, #3410, #3416, #3418, #3422-#3424, #3431); the tracker ingest skips pull_request runs (#3433); the Slack profile enrichment cache stays API-written (#3430).

## [2.13.5] - 2026-11-18

### Added
- GitHub: the API mints an installation token per repository for owners listed in `GITHUB_APP_REPO_OWNERS`; other calls keep `GITHUB_APP_INSTALLATION_ID` (#3182).
- Defer: `defer-task` can wake on `vcs.pr.checks_done`, when every required check finished on the PR head (#3260).
- Tasks: `statusKind` records why a task ended, shown in task details and lists (#3303).
- Users: custom avatars (`manage-user` `avatar`) and an agent-fs file picker (#3288).
- Credentials: fresh usage telemetry with lowest-usage key selection (#3240), and opt-in pace ranking for pooled keys (#3262).
- UI: usage cards show a quota pace line with shortage or overage (#3243); an admin "Add me to ranking" button on Home (#3238).

### Changed
- agent-fs pins bumped 0.18.32 -> 0.18.33.
- Dependencies: worker harness bumps for claude-code, anthropic sdk, amp, grok, kiro and qwen (#3239, #3280); `azure/setup-helm` 5.1.0 (#3315); templates-ui `next` 16.4.5 (#3234).
- Apps: app-sync passes run up to 3 at a time (#3244).
- Pre-push: the hook runs only the nearest affected tests and lints changed files; CI stays the authority (#3287, #3292).
- CI: shorter Merge Gate verdict and less repeated CI work (#3252).
- Prompts: trackers route to sheets and diagrams to boards (#3241).
- Tests: a test cleanup campaign consolidated duplicate suites and replaced copied fixtures with production contracts, with its ledger and test-line budget in the testing docs (#3253-#3336).
- Docs: Goals playbook (#3279); contractor credential, supplier confirmation and competitor brief guide updates (#3236, #3245, #3246); TLA+ specs synced (#3237); swarm-scripts skill seed patches (#3235); MCP.md and the MCP tools reference list the `manage-user` `avatar` field.

### Fixed
- Slack: Lead follow-up outcomes post to the Slack thread (#3316).
- Workflows: step output size counts UTF-8 bytes (#3267).
- Sandbox: shell startup files are blocked before limits apply (#3269).
- Assets: the dashboard's logged-in user can write its own personal keys (#3261).
- Scripts: `memory_rate` accepts the `memoryId` alias (#3232).
- UI: boards and sheets open as live embeds in Files and session previews (#3289); a malformed saved connection configuration no longer breaks the page (#3283); the lead's cut reply and its resume fold into one answer (#3296); message bubble sizing (#3268, #3298); sessions phone screens and sidebar alignment (#3242, #3247, #3263).

## [2.13.4] - 2026-11-17

### Added
- Pages: an org design system (`design-system-get`, `design-system-set`, `GET`/`PUT /api/design-system`) restyles every version 2 page that sets no theme, with tokens, fonts, logo, a light/dark lock and a chart palette (#3225).
- Slack: simple HITL approvals (one approval, boolean, single-select up to 5 options, or one-line text) are answered with inline buttons in the card (#3202).
- Chat SDK: `register-chat-channel` takes a Telegram `defaultThreadId`, used by channel-only `chat-post` calls (#3194).
- UI: both sessions panes are tab groups, and linked assets open as tabs (#3226).
- Workflows: `system-one-decision` lists other OpenRouter decision models (#3228).

### Changed
- agent-fs pins bumped 0.18.29 -> 0.18.32 (#3227, #3231, and 0.18.31 -> 0.18.32 in this release).
- CI: unit tests and UI E2E run in 8 shards; PRs run only affected unit tests (#3201).
- Read-only MCP tools (skills, MCP servers, workflows and workflow runs) carry `readOnlyHint` (#3218).
- Dependencies: worker harness bumps for amp and goose (#3191, #3229).
- Docs: guides for contractor credential expiry (#3190), supplier order confirmations (#3216), unmatched bank transactions (#3219), guest accessibility requests (#3220) and partner data feed freshness (#3224); RFP, SLA breach, partner readiness and competitor brief guide updates (#3186, #3187, #3188, #3214); heartbeat spec sync (#3189); MCP.md regenerated for the Telegram default topic; `SCHEDULER_INTERVAL_MS` bounds in the environment variables reference.

### Fixed
- Tools: a session whose task already ended can no longer write (#3210).
- Workflows: recovery re-enters an orphaned agent-task step instead of creating a second task (#3215).
- Scripts: `ctx.swarm.task_storeProgress` goes through the store-progress tool, so attachments, citations and the other fields are kept (#3222); `memory_get` accepts the `id` alias (#3217).
- Scrubber: tokens before punctuation, 9 more vendor token shapes, PEM keys and object keys are redacted (#3223).
- Database: script run sources are deduplicated and retained space is reclaimed (#3200).
- Scheduler: an unusable `SCHEDULER_INTERVAL_MS` falls back to 10s instead of a tight loop (#3174); heartbeat rejects non-positive stall thresholds (#3173).
- RBAC: viewers can open authed pages (#3206).
- Chat SDK: the bot mention is stripped in every adapter form, and Discord mentions are named (#3203).
- Jira: ADF card URLs and ordered-list numbers are emitted (#3195).
- Git: GitHub and Azure DevOps remotes are detected by hostname (#3196).
- UI: Anthropic API keys with any `sk-ant-` prefix are accepted (#3230); zero-valued GitHub shorthand references are rejected (#3207); Slack HTTP transport guidance is corrected (#3157).

## [2.13.3] - 2026-11-16

### Added
- Internal AI: task titling and session summaries resolve Fireworks (`FIREWORKS_API_KEY`) and Bedrock (AWS credential chain plus `AWS_REGION`) credentials, after the existing providers (#3095).

### Changed
- agent-fs pins bumped 0.18.28 -> 0.18.29.
- Dependencies: worker harness bumps for amp, qwen, cursor sdk and fx (#3166, #3178).
- Docs: guides for competitor change briefs (#3159), RFP bid or no-bid reviews (#3160), service-level breach reviews (#3161), digital content license rights (#3162), marketplace partner launch readiness (#3163), employee offboarding access reviews (#3164), property maintenance request triage (#3165) and food supplier ingredient changes (#3175); maintenance triage guide drops unbacked claims (#3172); weekly release notes (#3183); `RUNNER_TERMINAL_TASK_GRACE_MS` and the Slack window fallbacks added to the environment variables reference.

### Fixed
- Runner: a task that turns terminal mid-session gets a grace window (`RUNNER_TERMINAL_TASK_GRACE_MS`, 45s) to end its turn, so its Claude cost is still recorded (#3179).
- Codex hook: extension rewrites of `apply_patch` are applied instead of dropped; a rewrite of any other non-Bash tool fails closed (#3177).
- Slack: a non-positive or non-finite conclusion settle or timeout value falls back to its default (#3176).
- fx: the tool-discovery prompt points at `toolbox` instead of the removed `capability_search` (#3168).
- Tests: the chunked-413 MCP test stops its client one byte over the cap (#3180).

## [2.13.2] - 2026-11-15

### Added
- Chat SDK: a Rocket.Chat adapter, kept in the repo with no new npm dependency; the instance URL comes from `CHAT_SDK_API_URL_OVERRIDES` (#3120).
- MCP: `/mcp-user` exposes code mode (`script-search`, `script-get-types`, `script-run`) as the requesting user, with short-lived run tokens and the new `script.run` / `script.search` verbs (#3144).

### Changed
- agent-fs pins bumped 0.18.27 -> 0.18.28.
- Scripts: one warm native harness per spec, so runs skip spawn and module load (#3147).
- Dependencies: worker harness bumps for claude-code, codex, amp, copilot, acp sdk and goose (#3142, #3154).
- Docs: guides for customer data access requests (#3140) and customer pricing change reviews (#3139); moderation appeals guide clarified (#3138); heartbeat spec synced (#3141); Rocket.Chat added to the README integrations line and the `CHAT_SDK_*` environment variables reference.

### Fixed
- Security: invoking a repo-scoped script connection requires `config.read.secrets` (#3137).
- UI: sheet cells paint the ellipsis and read-only object embeds get a label (#3143); dot-only GitHub owners stay out of smart links (#3155).
- Apps: app inputs keep the first keystroke after a page load (#3145).
- E2E: state coverage survives flaky reruns and stand-in ports are reserved (#3156).

## [2.13.1] - 2026-11-14

### Added
- Tasks: `get-task-details` fits responses to a size budget with the least loss (#3135).
- Runner: workers reap the git worktrees agents leave behind (#3118); the `WORKTREE_*` reaper keys are in Settings > Configuration, the docs and the agent prompt (#3121).
- Apps: low-level primitives for spec-only widgets (#3117).
- UI: a `<swarm-object>` page embed for sheets and boards (#3122); live `SwarmSheet` and `SwarmBoard` tags in Markdown files (#3116).

### Changed
- agent-fs pins bumped 0.18.26 -> 0.18.27.
- Providers: OpenAI credentials resolve subscription-first, with one trait per harness (#3100).
- CI: `agent-swarm-ui:latest` publishes on every main merge (#3126); main-tip image builds are never cancelled, superseded runs are skipped instead (#3127).
- Dependencies: Chat SDK packages 4.45.0 (#3128), agent-browser 0.43.0 (#3113), worker harness bumps for claude-code, opencode, dsh, amp, copilot, qwen and kiro (#3114, #3130).
- Docs: the review-loop routing and limits in workflows (#3131); guides for disputed product returns (#3109) and supplier performance reviews (#3111); guide corrections (#3106, #3107, #3108); heartbeat spec synced (#3112); seeded swarm-scripts skill patches (#3105); worktree reaper keys in the environment variables reference.

### Fixed
- Security: tasks apply the requester rule to steering and script runs (#3132); only the creator or a lead changes what a schedule runs (#3134); OAuth token, script-connection OAuth and MCP OAuth/proxy fetches check every hop and the resolved address (#3123, #3124, #3125); an unknown-team Slack sender gets unknown trust, not internal (#3103); only the owner may wire an owned global script as a script action (#3104); json-render `swarm.call` requires a path endpoint (#3110); the entrypoint passes repo fields to clone and sync as arguments (#3115).
- Keys: OpenRouter spend caps are treated as caps, not 5-minute rate limits (#3101).
- Agents: one saved model per agent when a profile and `MODEL_OVERRIDE` are both set (#3119).
- UI: the Codex model picker works with gateway credentials (#3133); a task's own model is no longer flagged as a pending agent change (#3099).
- Tests: the memory search scan count waits for the write's invalidation hook (#3129).

## [2.13.0] - 2026-11-13

### Added
- Defer: `defer-task` can wake on an external event such as `vcs.pr.merged` from GitHub (#3087).
- Repos: a per-repo merge policy record (`autoMerge`, `agentsMayMerge`, `notify`) in the repo guidelines (#3088).
- Workflows: an `hmac-sha1` webhook verification format for Vercel-style signatures (#3092).
- Hooks: native tool interception shims for claude, codex, pi and opencode (#3090).
- Primitives: `sheet-import-xlsx` and `sheet-export-xlsx` (#3038); HTTP routes to read and save boards and sheets (#3074); `ObjectEmbed` shows an editable board or sheet inside an app (#3093); a seeded boards-and-sheets skill for `ctx.sheets` and `ctx.boards` (#3073).
- Audit: scripts, skills, workflows and schedules record the creating and updating agent and person (#2825).
- Sessions: star sessions, star and hide groups, and open Done Slack sessions (#3051); Sessions follow-ups and their replies mirror into the Slack thread (#3048).
- UI: composer drafts, @ and / mentions, and smart paste (#3047); dismiss stale comments from the Files send tray (#3082).
- People: dismiss unmapped identities and hide `[bot]` logins (#3075).
- Check: drift and scoped E2E steps in `check:local` (#3086).

### Changed
- agent-fs pins bumped 0.18.25 -> 0.18.26.
- Performance: memory search reads and health counts run in worker threads (#3081, #3097); idle polls run read-only and take the write lock only to claim (#3089); app row lists scan in key windows (#3079); KV sweep batch yields are isolated from DB time slicing (#3052).
- Setup: onboarding proposes the newest catalog models and lets a ChatGPT subscription run on pi (#3085).
- Dependencies: worker harness bumps for codex, amp, dsh, kiro-cli and node (#3059, #3080).
- Evals: `EVALS_API_KEY` is required when serving with `NODE_ENV=production` (#3062).
- Docs: the Software Factory playbook (#3083); guides for marketplace partner payout exceptions (#3069), marketplace moderation appeals (#3068), inventory exception handoff (#3067), service capacity planning (#3058), customer billing disputes (#3057), support to engineering escalation (#3056) and marketplace catalog discrepancies (#3055); guide corrections (#3054, #3065, #3066); TLA+ specs synced (#3071); the `update-repo` reference names `mergePolicy`.

### Fixed
- Security: Slack email linking and Work Object access fail closed on unknown teams (#3094), and senders link by profile email only on this Slack team (#3091); shared-drive invites are limited to the operator key and users (#3098); AgentMail links inbound senders only when AgentMail authenticated them (#3050); GitLab webhook senders link by email only when it is an address (#3077); param-rendered env and secret workflow input is gated (#3049).
- Providers: pi accepts every provider key pi-ai resolves, including `FIREWORKS_API_KEY` (#3096).
- Worker: prek pre-push installs in ad-hoc clones through `init.templateDir` (#3084).
- Primitives: `object-reindex` takes a prefix and `dryRun`, and names the fix when a sheet lost its id (#3076).
- Sessions: a Slack channel or DM lists as one session (#3061).
- Files: JSON uploads go to agent-fs as octet-stream (#3060).
- UI: UUID generation works on HTTP origins (#3031); unused template recommendation card and `Link2Icon` removed (#3072, #3070).
- Tests: each bundled extension gets its own validation budget (#3078).

## [2.12.0] - 2026-11-12

### Added
- Primitives: an object pointer table and `ctx.objects` over agent-fs (#2994), kept in sync through agent-fs `file.changed` webhooks (#3037).
- Primitives: a sheet kind with a formula engine worker and `sheet-*` tools (#3014).
- Primitives: `ctx.boards` and `board-*` tools over Excalidraw element JSON (#3013).
- Scripts: generic `ctx` namespaces over SDK tool groups (#2993).
- Agents: operator-only delete and restore through `agent_history` (#3023).
- UI: Claude pre-tool updates show as progress lines and finished reasoning as Thought (#3011).
- E2E: the contract suite runs as 3 parallel shards plus a strict merge (#3006), reports to the results tracker with coverage (#3027), comments the changed API lines no scenario runs (#3007), uses a 1 s Slack tick with one flaky rerun and a quarantine file (#3004), and gates new unit tests outside an allowlist with CLI scenarios in the strict gate (#3032).

### Changed
- agent-fs pins bumped 0.18.24 -> 0.18.25.
- Dependencies: harness bump 2026-11-11 (#3045); agent-browser 0.42.0 (#3003).
- CI: Playwright is a required Merge Gate job with 4 shards and dashboard coverage (#3036).
- Tests: 87 API unit test files the e2e contract suite already covers were removed (#3042).
- UI: the dead `/chat` page was removed (#3029).
- Docs: the runtime is called a harness, with harness vs provider defined (#3041, #3040); new guides for operations shift handoff (#3020), supplier security evidence review (#3022), customer commitment tracking (#3000) and delivery delay handoff (#3002); HITL gates wording (#3001); TLA+ specs synced (#3005); seeded skill patches (#2998); the `create-workflow` `input` reference names the `config.read.secrets` requirement.

### Fixed
- Security: workflow env and secret input requires `config.read.secrets` (#3046); the swarm API key is compared in constant time (#3015); GitLab and Azure DevOps webhook credentials compare without throwing (#3012); native script children run as `nobody` when the API runs as root (#3033).
- Scrubber: Convex deploy keys and URL forms of known secrets are redacted (#3043), including URL-encoded secrets containing `%` (#3044).
- Workflows: a join holds while a branch is pending its retry (#3019); retry outputs are validated against the node schema (#2999).
- Heartbeat: the reboot sweep leaves workflow-step recovery to the engine (#3008) and does not claim a superseded task failed when no resume is created (#3009).
- Tasks: the task-started event is emitted only after commit (#3010).
- Slack: direct reads skip file downloads by default (#2997).
- UI: OpenCode Go is listed on the AI providers page and opencode accepts `OPENCODE_API_KEY` (#3039); stale late clipboard copies are ignored (#3021); stale MiddleTruncation resize callbacks are cancelled (#3024); issue #3016 addressed (#3035).
- Tests: `use-url-search-state` tests wait for the outcome instead of a fixed sleep (#3026).

## [2.11.0] - 2026-11-11

### Added
- GitHub: workers authenticate `git` and `gh` with GitHub App installation tokens when `GITHUB_APP_INSTALLATION_ID` is set (#2988).
- Workflows: webhook triggers filter deliveries by header and JSON body field, with `github`, `gitlab` and `standard-webhooks` presets (#2953).
- Workflows: opt-in terminal run retention with `WORKFLOW_RUNS_RETENTION_DAYS` (#2819).
- DB retention: new installs start with retention on (#2956).
- MCP: `/mcp-user` sessions can subscribe to task-completion webhooks through MCP Events (#2972).
- Context: a per-session request composition manifest (#2458), with exact pi/opencode parts and a per-provider token ratio (#2469).
- Tasks: a key-limited task retries on another key of the same profile (#2964).
- Slack: task-tree presentation is optional (#2971).
- Runtime pools: persistent per-agent workspace volumes on Docker (#2941), with a workspace switch on the pool form (#2958).

### Changed
- Deploy: prod deploys after every release (#2975).
- CI: GitHub schedule triggers dropped; an external scheduler dispatches those workflows (#2968).
- Dependencies: bumped claude-code, pi, amp, copilot, goose and the Anthropic SDK (#2959), pi, opencode and amp (#2987), and `docker/login-action` (#2990).
- Docs: new supplier invoice discrepancy review guide (#2949); playbook and pattern cross-links (#2944, #2947, #2961); TLA+ specs synced (#2976); env var reference covers `WORKFLOW_RUNS_RETENTION_DAYS` and the MCP Events flags.

### Fixed
- UI: long sessions open fast and stay pinned to the end (#2992).
- Workflows: completed siblings' successors run when a parallel node parks (#2957); a join's successors are owed from the commit that closes it (#2974); step outputs and queued successors survive two walkers finalizing a run (#2966); stopped retry and wait pollers stay stopped (#2963, #2991).
- Tasks: a fallback resume keeps the crash budget (#2970); no key retry when the task did not record its failed key (#2967).
- Memory: search no longer blocks the event loop (#2960); health counts and FTS sync stop scanning whole tables (#2977).
- Slack: no outcome cards for long-finished tasks (#2989); lifecycle icons can be explicitly disabled (#2978).
- Config: malformed worker concurrency values (#2984), e2b stack wizard integers (#2983) and context-preamble token budgets (#2985) are rejected or fall back to defaults.
- DB retention: an empty retention env value stays authoritative on first boot (#2965).
- Docker: the worker Playwright version is pinned to the ui-e2e version (#2979).
- Models: Helmcode DeepSeek V4.1 Flash display name corrected (#2952).
- Tests: spawned API servers exit with their test run (#2962); fixed sleeps replaced with polling (#2955, #2969, #2986).

## [2.10.0] - 2026-11-10

### Added
- Runtime pools: a built-in Kubernetes pool provider (#2908), enabled in the dashboard (#2929).
- Models: model groups with a schema, REST CRUD and seeded tier groups (#2850).
- UI spec: card buttons can run `script` actions, limited to global scripts pinned by content hash in `UI_SPEC_SCRIPT_ACTIONS` (#2894).
- Extensions: `POST /api/tool-hooks` runs `pre.tool.call` hooks for harness-native tool calls (#2937).
- Workflows: a webhook trigger can drop deliveries by event type with `events` and `eventHeader` (#2936).
- GitHub: mention and review tasks need a trusted sender; `GITHUB_ALLOWED_SENDERS` adds logins to the trusted set (#2891).
- Costs: SystemOne decisions are recorded on the task's session costs, with an optional `taskId` on `system-one-decide` (#2938).
- Users: a user merge runs as a resumable background job (#2942).
- Dreaming: memory-rating correction notes are applied as memory edits (#2925).
- Evals: opt-in API extension install for a run (#2927).

### Changed
- agent-fs pins bumped 0.18.23 -> 0.18.24.
- Deploy: prod deploys from `:prod` three times a day; `:latest` still moves on every merge (#2934).
- Memory: `MEMORY_DEMOTION_FLOOR` defaults to `0.5`, so only memories rated wrong are demoted (#2922).
- Dependencies: bumped the ACP SDK, amp and qwen (#2940), and amp again (#2906).
- CI: fork PRs whose description fails the PR Body check get a comment (#2915).
- Docs: new guides for customer renewal review (#2950) and support knowledge conflict review (#2907); playbook cross-links (#2902, #2904, #2945, #2946); the PR description rule moved to where outside contributors read first (#2916); workflows spec synced (#2931); env var and MCP tool references cover `UI_SPEC_SCRIPT_ACTIONS` and webhook event filters.

### Fixed
- DB: the event loop is handed back between DB statements (#2935).
- Users: user audit columns are indexed and `deleteUser` no longer scans JSON (#2933).
- Workflows: a cut task is superseded when its workflow step carries on (#2932); event wait subscriptions survive a run resume (#2928).
- Memory: review tasks stop recalling other review tasks' `task_completion` memories (#2924).
- Security: bearer, user and session tokens are generated without modulo bias (#2882).
- ACP: `ACP_TARGET` values are normalized (#2920).
- Chat SDK: spaces at message boundaries are preserved (#2888).
- Slack: code is preserved during mrkdwn conversion (#2910).
- GitLab remotes are detected by hostname (#2919).
- Specs: the run-props verdict cache is keyed on the root module (#2923); TLC runs in heartbeat `run-props.sh` are resumable and shared (#2921).
- Tests: the UI task preview test waits for the lazy body instead of 20 ms (#2930).

## [2.9.1] - 2026-11-09

### Added
- Tasks: first-class json-render UI specs on task output through `store-progress` `uiSpec`, rendered in Slack outcome cards, the session view and Chat SDK channels; gated by `UI_SPEC_ENABLED` and `UI_SPEC_ACTIONS_ENABLED` (#2876).
- Providers: reasoning text is captured for claude, codex and pi (#2869), and `session_logs` stores per-line reasoning counts (#2893).
- Usage: current provider limits and observed window usage (#2870); subscription cards with quota meters on the Usage page (#2890).
- Apps: an `app.action` step can start a SessionThread session (#2889); the PageFrame component plus three app-component fixes (#2884).
- Runtime pools: opt-in Docker isolation keys `DOCKER_RUNTIME`, `DOCKER_HARDENED` and `DOCKER_PIDS_LIMIT` for provisioned workers (#2881).

### Changed
- Docker: bumped amp and qwen (#2874), and amp again (#2886).
- Docs: weekly release notes for the week of 2026-11-09 (#2899); heartbeat spec synced (#2878); env var and MCP tool references cover `uiSpec` and the UI spec flags.

### Fixed
- Usage: pre-307 sessions are attributed to their task credential (#2898).
- Extensions: `sql-admin-only` allows `db-query` when the source task id has no task row (#2897).
- Workflows: a superseded step task is marked superseded once its retry is queued, and `defer-task` `wakeOn` counts it as failed (#2892).
- Slack: human thread replies no longer depend on worker routing requirements (#2628); a reload during the boot Slack start no longer returns 500 (#2873).
- UI: task cards show in the link preview split screen (#2887); chart axis labels stay apart and Home rows stay readable on phones (#2871).
- Heartbeat: TLC memory and auto workers are bounded (#2875).
- CI: gitleaks fetches ride out GitHub release 504s (#2885); Slack Visuals Publish validation accepts fork PRs (#2877).
- Tests: the Slack approval test environment is isolated (#2895); inherited System One test defaults are cleared (#2872).

## [2.9.0] - 2026-11-08

### Added
- GitHub: GitHub Enterprise Server support through `GITHUB_URL` and `GITHUB_API_URL`; dashboard links follow the configured host (#2808).
- Slack: `SLACK_MODE=http` is served by a native signed receiver (#2857); agents can post json-render cards to Slack and Chat SDK channels (#2844); approval cards are marked resolved in place (#2840).
- Import: opt-in boot-time file import of workflows, skills, scripts and agent instructions via `SWARM_IMPORT_SOURCES[_FILE]` (#2805).
- Seed: per-kind opt-out flags `SEED_SCRIPTS_ENABLED`, `SEED_SKILLS_ENABLED`, `SEED_WORKFLOWS_ENABLED` and `SEED_SCHEDULES_ENABLED` (#2800).
- UI: in-app files, Work/Connect/Build navigation, use-case groups and Home (#2734); answer a session's approval request in place (#2851); mobile and desktop layout fixes from the UI audit (#2863).
- Apps: catalog batch with approval, agent-fs files, split drawer, dialog and charts (#2810); the SessionThread component and app-page steering source (#2760).
- Extensions: a `sql-admin-only` template that gates `db-query` by the task creator's role (#2824).
- Dreaming: skill routes are batched per target skill and skill caps rise to 6/2 (#2856).

### Changed
- agent-fs pins bumped to 0.18.23 (#2862).
- Docker: bumped claude-code, opencode, amp, copilot and qwen (#2831), and amp again (#2842).
- Worker: provider binary checks moved from the shell entrypoint to Bun (#2823).
- Performance: the boot re-scrub sweep is selective and load-paced with a forward-only mode (#2811); `db-query` reuses worker children instead of spawning one per query (#2813).
- Docs: prompts steer small chat tables and charts to a json-render card (#2860); extension authoring is internal first (#2848); decision provider guidance for ping and the workflow skill (#2843, #2841); team collaboration secrets claim corrected (#2829); AI operations governance guide leads answer-first (#2830); heartbeat spec synced (#2832); seed skill patches (#2828).

### Fixed
- Slack: buffered thread replies persist across API restarts (#2861) and fold into the pending Lead task (#2849); block dedupe matches word boundaries by code point (#2859); inbound messages are identified in retry logs (#2855); approval cards show dashboard responder names (#2847); the tree stall threshold is validated (#2817).
- Worker: provider dependencies are validated at task start (#2858).
- Savings: savings are available before today's first rollup (#2867).
- UI: session approvals show before live activity (#2864); Files reading width matches agent-fs (#2854); agent files show with the reply and my message time sits at the bubble edge (#2852).
- Config fallbacks: invalid values fall back to defaults for heartbeat stall thresholds and resume-generation limit (#2838, #2837), the multi-runtime stale threshold (#2821), the task eligibility scan cap (#2836) and the heartbeat pool scan batch size (#2807).
- Keyed write retries survive a slow first attempt (#2820); `get-swarm` marks wakeable pool agents as on demand (#2815).
- Evals: three grader false negatives fixed in docs-suggestion, implement-review and fanout-research (#2865).
- Tests: Chat SDK Slack adapter e2e through slack-mock HTTP delivery (#2853); savings test clocks pinned (#2814, #2822); the Toaster unmounts before happy-dom unregisters (#2839).

## [2.8.3] - 2026-11-07

### Added
- Savings: a fleet savings page at `/usage/savings` (#2779); scripts are priced and show their saving on script pages (#2776); a schedule's saving shows in the rail, header and list (#2777); workflow savings get a daily rollup, a Saved (30d) list column (#2772) and totals with components (#2780).
- Scripts: a stdlib `retry(fn, opts)` helper, method-aware `ctx.stdlib.fetch` retries, and `ctx.swarm` bridge retries on 429 and transient 5xx (#2790).
- Slack: threads with several people name every participant, with a trust level; external and unknown people are untrusted (#2767).
- Tasks: link a task to a registered repo from the Create task dialog (#2804).

### Changed
- Worker image: context-mode is removed from the image and the Claude, Codex and opencode adapters; `CONTEXT_MODE_DISABLED` and `CONTEXT_MODE_EXTERNAL_MCP_NUDGE_EVERY` are now ignored (#2812).
- Docker: bumped codex, amp, grok, kiro, qwen, copilot and the Anthropic SDK (#2788), and amp again (#2818).
- Docs: small-company playbooks lead with what Agent Swarm does (#2786); task lifecycle grace timer wording (#2787); seed skill patches for swarm-scripts and work-on-task (#2785).

### Fixed
- Slack: author lines cannot be forged, and every requester lookup carries `userTeam` (#2771).
- Savings: the fleet savings summary and job lists load in a few statements (#2809).
- opencode: installed MCP servers use the local command-array stdio shape (#2793); OpenRouter gateway model ids have a catalog entry (#2784).
- Scrubber: a structural rule match inside a vendor secret redacts the whole secret (#2783); the gitleaks `true|false|null` allowlist is anchored as a whole (#2796).
- Dreaming: triage docs are sent once, partial cost is labelled, and skill routes carry forward (#2792).
- Docker: context-mode was pinned to a Node 22 compatible release before its removal (#2789, #2806).
- Tests: config cleanup settles and the star toast is awaited (#2782).

## [2.8.2] - 2026-11-06

### Added
- Models: a model profile can list same-harness `fallbacks`; a task that ends on a provider error (rate limit, seat, overload, auth, empty key pool) hops to the next one (#2736).
- Workflows: the modelled automation saving shows in the workflow header, a Savings tab and a daily chart (#2768); the session cost curve recalibrates from a deployment's own sessions (#2770).
- Apps: a Chart component, a Metric sparkline and a sidebar app shell (#2769).
- UI: app icons and agent avatars from an https link or an agent-fs file (#2729); agent-fs style markdown on every Streamdown surface (#2765).
- Docs: local TEI embeddings with a Compose overlay (#2751), an AI operations governance guide for small companies (#2742) and a small tech team operating model guide (#2744).

### Changed
- agent-fs pins bumped 0.18.18 -> 0.18.22 (#2761).
- Docker: bumped amp (#2762).
- Workflows: definition cleanup is scoped to deleted runs (#2740).

### Fixed
- CI: prod deploys when newer main commits skip the docker-and-deploy trigger (#2773).
- Security: starting Linear/Jira OAuth requires admin auth (#2756); feedback endpoint URLs that include credentials are rejected (#2755).
- Skills: YAML block scalar descriptions parse, and metadata after indented block scalars is kept (#2763, #2764).
- Seed: template updates land on workflows whose only change is a setting (#2757).
- Comb: `0.0.0.0` counts as unreachable in browser reachability checks (#2754).
- Chat: `splitChatMessage` no longer loops on a surrogate pair at a tiny limit (#2753).
- UI: markdown snippets share the GitHub Monaco theme (#2766).
- Docs: step replay claim in the worker recovery guide (#2758).

## [2.8.1] - 2026-11-05

### Added
- UI: native-style phone header and page action sheets (#2735).

### Changed
- Docker: bumped amp, gemini and the claude-managed SDK (#2743).

### Fixed
- Docker: the v2.8.0 full worker image installed the context-mode Claude and Codex plugin marketplaces unpinned and baked plugin 2.1.0, which requires Node 24.15.0 or later. The image ships Node 22, so the plugin's hook denied every Bash call in sessions with context-mode on. Both marketplaces are now pinned to v1.0.169, the same version as the context-mode CLI. Upgrade from 2.8.0 if you run workers with context-mode on. Releases before 2.8.0 are not affected: their images were built before upstream moved to its Node 24 line (#2741).
- Scripts: a native run ends when the script's default export resolves (#2737).

## [2.8.0] - 2026-11-05

### Added
- Workflows: each run is pinned to the workflow definition it started with (#2727).
- Models: profile validity check (`check-model-profile` MCP tool), credential allowlist, tier alias and a profile picker (#2219).
- Tasks: a `store-progress` completion can hand its follow-up to a live chained child via `chainedTaskId` (#2699).
- Memory: learnings use a line-2 rule format with a write-time noise floor (#2697); dreaming triages learnings into `/longterm` before their TTL (#2696).
- UI: preview agent-fs files and pages in a side panel from task and session pages (#2709); entity versions refresh in open views (#2712).
- Apps: an app icon (`icon` on `app-upsert`) and a Table | Tiles toggle on the Apps page (#2686).
- Claude: SDK interrupt and redirect support (#2695).
- Docker: kiro-cli migrated to 3.0.0 (#2703).
- Docs: worker recovery guide (#2723), choosing an AI operating model guide (#2722), small-company workflows atlas (#2724) and the boxd runtime provider page (#2708).

### Changed
- agent-fs pins bumped 0.18.16 -> 0.18.17 (#2719) and 0.18.17 -> 0.18.18 (server image, worker CLI, skill tag, `@desplega.ai/agent-fs-just-bash`).
- Docker: bumped claude-code, cursor, qwen, amp (#2702), dsh and amp (#2728), and agent-browser to 0.41.2 (#2704).
- CI: a red PR Body check blocks merges (#2725); TLC workers are capped in the heartbeat `tlc.sh` spec (#2706).

### Fixed
- Memory: learnings dedup against all of `/longterm` and expire after 30 days (#2677).
- Slack: inbound deliveries from other workspaces are dropped (#2682).
- Workflows: deployment circuit-breaker limits are validated (#2730); a Slack notify whose client is not ready fails instead of reporting success (#2705) and is not posted after the step deadline aborts the readiness wait (#2707).
- Providers: the default prompt-size cap applies when `MAX_SKILL_CHARS` is non-finite (#2731).
- Heartbeat: non-finite `HEARTBEAT_INTERVAL_MS` values are rejected (#2721).
- agent-fs: ambiguous stored keys are rejected and a bad `Content-Length` is omitted (#2673).
- Scripts: bridged tool refusals report outer `success: false` (#2701).
- ACP: mixed-type JSON env-key arrays are rejected (#2700).
- UI: readable model column with a model details card (#2726), compact page header without the top gap (#2710), page header summary opens by tap and keyboard (#2716), and consistent toast offsets (#2711, #2718).
- Tests: the human-free batch-boundary test no longer depends on sibling order (#2717).

## [2.7.10] - 2026-11-04

### Added
- Resume: the resume preamble flags the tool call that never got an answer (#2680).
- Sessions: resource sessions are grouped by kind and show their names (#2688).
- Apps: a `SchemaForm` component (#2593).
- UI: a columns menu on grids that auto-hide columns (#2687); the GitHub star nudge also shows for existing tasks (#2681).
- Extensions: the comms-adherence-gate self-test judges operator fixtures (#2659).

### Changed
- agent-fs pins bumped 0.18.15 -> 0.18.16 (server image, worker CLI, skill tag, `@desplega.ai/agent-fs-just-bash`).
- Performance: the API logs the request path and slowest SQL statements of an event-loop stall (threshold `EVENT_LOOP_STALL_WARN_MS`, default 1000 ms) and batches retention DELETEs (#2667); KV sweep batches are capped (#2685); unhandled GitHub webhook events are acked before the body is read (#2679); Slack render-v2 reconciles cost less and threads render on task events (#2668).
- Docker: bumped dsh, amp and cursor (#2689).
- Docs: lead access to agent-scoped memories (#2665) and a link to the self-hosted team platform guide from Deployment (#2674).

### Fixed
- Slack: a socket watchdog restarts a dead Socket Mode socket (#2666); a top-level 1:1 DM counts as addressed to the bot (#2683).
- Chat SDK: Slack commands and inbound text (#2690).
- Scripts: `structuredClone` is available in QuickJS (#2694).
- Tasks: child tasks inherit the parent's VCS identity as a unit (#2669).
- UI: table filter popovers fit the viewport (#2676), phone lists show full titles and the bulk bar fits on two lines (#2664), and the Slack Connect card says its button emails the invite (#2684).
- CI: the gitleaks self-test AWS key id always matches the rule (#2663); the db-client busy-gate test asserts by probe count (#2675).

## [2.7.9] - 2026-11-03

### Added
- Improvements: agents draft product improvements for Desplega with the `submit-improvement` MCP tool or `POST /api/improvements`; only a person can approve and send one. `IMPROVEMENTS_ENABLED=false` turns it off (#2632).
- RBAC: a built-in auditor role that grants the All users session scope (#2631).
- Apps: Table row selection and bulk actions (#2655); column filters, loading and error states, and muted values (#2656); smart links, tooltips and cell popovers for tables, detail lists and cards (#2653).
- UI: a one-time GitHub star nudge after the fifth dashboard prompt (#2652).

### Changed
- agent-fs pins bumped 0.18.14 -> 0.18.15 (server image, worker CLI, skill tag, `@desplega.ai/agent-fs-just-bash`).
- Performance: independent awaits on the worker, hook and Slack hot paths now run in parallel (#2642).
- Docker: bumped pi, ACP SDK, amp and kiro (#2636, #2649); agent-browser 0.41.1 (#2637).
- Docs: corrected the documented Codex default model (#2626), removed the obsolete harness verification TTL setting (#2643), added the 2026-11-02 release notes (#2634) and synced the TLA+ specs (#2639).

### Fixed
- Sessions: delegated tasks are grouped under the turn that dispatched them, through a new `dispatchedByTaskId` column (#2654).
- Onboarding: swarm setup links are redacted and credentials are saved privately (#2650).
- Codex: OAuth key suffixes are slot-unique (#2646), sparse OAuth slot availability is preserved (#2645), and `CONTEXT_MODE_DISABLED` is honored from the session env (#2638).

### Removed
- Runner: the obsolete YOLO mode (`--yolo` flag and `YOLO` env var); failed tasks are logged and the runner keeps polling (#2648).

## [2.7.8] - 2026-11-02

### Added
- Tasks: a terminal `skipped` status. `store-progress status: "skipped"` with a one-line reason ends a task that is not the agent's to handle without posting to Slack or creating a lead follow-up; the trigger message gets `SLACK_REACTION_SKIPPED` (default `mute`) (#2571).
- Sessions: an opt-in All users read scope (`scope=all` or the `X-Swarm-Session-Scope: all` header) for users holding the `session.read.all` grant (#2630).
- E2E: a strict black-box coverage contract for every route, MCP tool and workflow node type, run by the merge gate (#2605).

### Changed
- Docs: model tier selection for tasks (#2629) and the heartbeat spec (#2622).
- Evals: benchmark 1.0 published from the weekly run (#2621).
- Docker: bumped amp and qwen (#2620).

### Fixed
- Tasks: an empty `outputSchema` (`{}`) means no schema, so workers no longer complete with the literal output `{}` (#2633).
- Usage: pi and Codex usage and context windows are recorded correctly (#2618).
- CLI: `claude-managed-setup` help documents `AGENT_SWARM_API_KEY` (#2627).

## [2.7.7] - 2026-11-01

### Added
- Tasks: every new task gets a short display title from the cheapest configured model; `TASK_AUTO_TITLE_ENABLED` and `TASK_AUTO_TITLE_MODEL` control it (#2604).
- Pages: a token-based design system (`designVersion` 2) with `theme` presets and `themeTokens` overrides on `create-page`, plus the `paper` app theme (#2607).
- UI: simpler task creation with session drafts (#2609).
- Follow-ups: `FOLLOW_UP_GATE_MODE=shadow` records a verifier verdict beside each follow-up of the schedules in `FOLLOW_UP_GATE_SCHEDULE_IDS`, without skipping or delaying it (#2599).

### Changed
- Seed: the default schedules drop `daily-workflow-health-audit` (its queries moved into `daily-status-report`), and `daily-swarm-update-check` now runs the new `swarm-update-check` script instead of an LLM task (#2612).
- Merge gate: E2E is skipped on PRs it cannot see, and history checkouts are blobless (#2611).
- agent-fs pins bumped to 0.18.14 (#2616).
- Docker: bumped claude-code, opencode, amp and kiro (#2602, #2617).

### Fixed
- Database: queued writers no longer spin the event loop behind an external write lock such as a Litestream snapshot (#2614).
- Pages: the page-session cookie is Secure, and localhost frame-ancestors fail closed, when `NODE_ENV` is unset (#2608, #2610).
- Profile sync: an untouched profile file no longer overwrites a newer DB edit at session end or on self-edit (#2600).
- Codex: the app-server launches on the gateway provider, so gateway turns no longer fail on a provider mismatch (#2606).
- Tasks: small unfiltered task pages use the `lastUpdatedAt` index (#2615).
- UI: session timelines show steering receipts (#2613).

## [2.7.6] - 2026-10-31

### Added
- Slack: people can type `!leave` in a thread to make the swarm stop following it, with no agent turn needed (#2585).
- Runtime pools: Docker pools can share one optional persistent cache across their runtimes, configured through the pool API (#2577).
- Script runs: `ctx.step.agentTask` now applies the same follow-up re-delegation guard as `send-task`; migration 266 records the launching session's task (#2596).
- UI: the Sessions page and task details share one transcript, with tool calls summarized per run and a live working timer (#2587).
- UI: worker step rows, inline tool details and a single task details card; dev-only in-page review notes behind `DEV_NOTES=1` (#2595).

### Changed
- Performance: synchronous SQLite work (session visibility, task counts, memory GC and FTS reconcile) yields the API event loop instead of starving it (#2588).
- Entrypoint: API readiness polling moved from shell into Bun, with a per-request timeout (#2581).
- Worker image: claude-code 2.1.314, codex 0.166.0, opencode 2.2.3, amp, kiro 2.36.0, fx 0.0.16 and ACP SDK 2.2.0 (#2583, #2591).

### Fixed
- send-task: follow-up sessions can dispatch distinct next steps; the guard only blocks re-sending the same work (#2589).
- Script runs: a step's `parentTaskId` now requires `task.parent.attach`, so a script cannot parent a step on a foreign task (#2597).
- Runtime pools: built-in boxd environment settings are honored (#2594).
- Task failure audit: model output limits are classified separately from credential errors (#2592).
- UI: a follow-up composer reads the promoted task's status before reporting that it started (#2590).

## [2.7.5] - 2026-10-30

### Added
- Providers: fx (Vercel Labs' terminal coding agent) as a native ACP harness provider, with mid-turn steering, session resume and a loopback MCP forwarder (#2576).
- pi: `openai-codex/<id>` models run on the codex_oauth ChatGPT subscription pool, with no `OPENAI_API_KEY` needed (#2574).
- Slack: agents can call `slack-leave-thread` to stop receiving a thread's messages until the next @mention (#2570).
- Seed: schedule templates declare a `targetType` (agent-task, workflow or script); `dreaming-daily` now fires the dreaming workflow directly instead of spending a worker session (#2572).

### Changed
- Sessions: the session list, count and tree read from `session_summaries`; migration 259 adds open-task counts and indexes (#2569).
- Worker image: amp and qwen bumps, qwen to 0.26.4 (#2573).

### Fixed
- Extensions: `pre.task.steer` hooks can block and rewrite task steering (#2575).

## [2.7.4] - 2026-10-29

### Added
- Runtime pools: boxd microVMs as a runtime provider, configured with `BOXD_API_KEY` (#2354).
- Workflows: inline script nodes accept per-run environment variables (#2560).
- Sessions: groups sit under the Inbox, filed sessions no longer show twice, and finished sessions move to Done on their own (#2566).
- Comb: the file header copy button copies the file's contents; the path moves to a hover card (#2555).

### Changed
- Worker image: agent-fs pins 0.18.13, agent-browser 0.41.0 (#2565) and harness bumps for acp, amp, qwen, opencode and goose (#2557).
- Repo: TLA+ heartbeat spec synced with main (#2564).

### Fixed
- Tasks: the task search backfill paces itself and keeps resuming through a locked database (#2556).
- Slack: inbound messages keep table rows and files inside shared messages (#2561).
- Tasks: deferred worker completions no longer trigger completion review or `onCompleted` follow-ups early (#2558).
- MCP docs: generated tool descriptions show resolved constant values (#2563).
- UI: setup waits for saved model configs before leaving (#2559).

## [2.7.3] - 2026-10-29

### Added
- Agents: each agent can post to Slack under its own icon (an emoji, an image URL, or the Slack app's icon) through `update-profile` `slackIcon`; `slack-update` keeps the icon a message was posted with (#2551).
- Deploy: one-click deploy from a cloud-init paste on any VPS, plus DigitalOcean image and Railway template options (#2528).
- Comb: Files turns on by default when a browser can reach agent-fs; `COMB_ENABLED` overrides and `AGENT_FS_PUBLIC_URL` sets the browser URL (#2544).
- Evals: pi runs against Helmcode direct with a `helmcode` preset (#2548).
- Docs: dreaming loop guide (#2552).

### Changed
- Tasks: `get-tasks` `search` runs through an FTS5 token index. It matches words or phrases with a prefix match on the last word, or a task id by prefix; it is no longer a substring match (#2553).
- Performance: slow queries from the query audit are indexed and rewritten (#2531); session chain summaries live in trigger-kept tables (#2534); sidebar lists load with the tree and refetch less (#2535).
- Release notes show the pinned agent-fs version (#2550).
- Worker image: agent-fs pins 0.18.12 (#2549), agent-browser 0.40.0 (#2540) and harness bumps (#2538).
- Repo: `glama.json` for the Glama MCP directory (#2546); TLA+ specs synced with main (#2541).

### Fixed
- Slack: an event whose socket ack fails because the client is not ready is still processed (#2490).
- Comb: Files-page sends are attributed to the comment author and show in sessions (#2545).
- Runner: the default lead profile is saved on first boot (#2537).
- UI: setup prepares the first session before leaving (#2542); Home uses a neutral greeting (#2539).
- Nightly E2E: the Codex chain save is gated on an in-container file check (#2554).

## [2.7.2] - 2026-10-28

### Added
- Install: `curl -fsSL https://agent-swarm.dev/install.sh | bash` is the short install URL, and the installer opens a tunnel by default (`--no-tunnel` or `AGENT_SWARM_TUNNEL=0` turns it off) (#2498).
- Memory: a change of embedding endpoint, model, dimensions or document prefix re-embeds stored memory and script vectors in the background (#2487).
- UI: Cmd+K is built from the route table and searches through per-entity providers (#2514); task titles match and results are keyed by swarm and user (#2519).
- Seed: the dreaming loop ships as seeded scripts, a workflow and a daily schedule (#2443).
- Skills: new `modernize-pr` skill and tighter code-quality review rules (#2500, #2512).
- Evals: the benchmark publishes as dated snapshots (#2491); onboarding QA gains a record mode for demo takes (#2530).

### Changed
- HTTP request auth resolves through one principal-resolution path (#2503).
- Scripts: the native script executor starts faster per run (#2484).
- Worker and UI images: agent-fs pins 0.18.11 (#2529, #2532), opencode, amp and qwen bumps (#2504), nginx-unprivileged and docker/login-action bumps (#2526, #2527).
- Docs: Slack Reply Gate playbook (#2492, #2495) and the onboarding demo as the README hero video (#2515); `.env.example` describes how embedding prefix changes apply.

### Fixed
- Telemetry: test, demo and scripts-only compose swarms stay out of production telemetry (#2499, #2501).
- Onboarding: the first-task step finishes when its task tree settles (#2497); a fresh tab refetches env presence for the org-name gate (#2511).
- Codex: app-server threads persist so sub-agent spawns can fork context (#2506); a login that duplicates an existing account warns (#2508); the nightly E2E carries the OAuth refresh chain (#2516).
- Sessions: every user can read schedule-run sessions (#2493).
- Dreaming: a manually triggered run finds the previous night (#2505); the dreaming workflow declares its gallery metadata (#2510).
- Database: `workflow_run_steps` is indexed on `(runId, status)` (#2489).
- Prompts: worker prompts cap auto-stash entries (#2520).
- Seed scripts: `gh-pr-snapshot` grades CI against the ruleset's required checks (#2507).
- Slack: visuals publish skips an empty staging dir (#2488) and CI bounds the optional ffmpeg install (#2502).

## [2.7.1] - 2026-10-27

### Added
- Onboarding: new installs bundle agent-fs behind the swarm API (`AGENT_FS_PROXY`) and local TEI embeddings (`EMBEDDING_QUERY_PREFIX`, `EMBEDDING_DOCUMENT_PREFIX`); `/setup` gains a Files step; Requester and Viewer users get API access; team invites with `/invite/{code}` links; `AGENT_FS_LINK_TARGET` picks where file links point (#2442).
- Memory: a store-progress `learning` that near-duplicates an existing swarm memory is not stored; the call returns `duplicate` with the matching key (#2485).

### Changed
- Worker image bumps claude-code 2.1.311, cursor 1.1.0, amp, copilot 1.0.104 and kiro 2.34.2 (#2481).
- Docs: TLA+ specs synced with main (#2483); `.env.example` lists the local-embedding and agent-fs proxy variables.

### Fixed
- Codex: terminal auth errors name the OAuth pool slot (#2482).
- Prompts: the codemode tool-discovery line fits codex and opencode (#2457).
- Runner: a long pi-mono lead session keeps its cost when it settles or aborts (#2480).
- agent-fs: `members/invite` returns the pending invite state and accept link (#2478).
- Setup: a first credential on an unused harness switches all agents to it (#2460).

## [2.7.0] - 2026-10-27

### Added
- Pi: tool deferral is on by default (`PI_TOOL_DEFERRAL=false` restores the old behaviour); non-core swarm tools and installed MCP server tools load through tool search (#2453). Each LLM call logs one `call_usage` line (#2451).
- Store-progress: an optional `learning` field writes a swarm memory tied to the task (#2472).
- Scripts: select a script executor (`native` or `quickjs`) per saved script or per run (#2464); both executors skip the duplicate `argsSchema.parse` the host already validated (#2465, #2466).
- Workflows: `trigger-workflow` takes `wait: false` to return once the run is created (#2441); a `workflow.run.finished` event fires when any run ends (#2452).
- Pages: `PAGES_FRAME_ANCESTORS` lets listed origins iframe public pages (#2454).
- Credentials: key availability is matched by key suffix, not the global pool index (#2436).
- Heartbeat: the gate wakes when the script runner is unhealthy (#2447).
- UI: a request composition panel and per-call prompt bar (#2471); a per-call cache-hit chip in the session log (#2450).
- Skills: agents know about the docs.agent-swarm.dev playbooks and guides (#2462).

### Changed
- agent-fs pins bumped to 0.18.9 (#2446, #2461, #2476).
- Worker image bumps dsh, amp and agent-browser (#2438, #2440, #2470).
- Dependencies: vulnerable root and docs-site dependencies bumped (#2448, #2449).
- Scripts: a tool-schema token probe for harness bumps (#2455).
- Docs: the Linear Delivery Loop playbook and template (#2463), the lead agent rulebook playbook (#2456), host requirements and a Docker disk cleanup guide (#2475), and TLA+ specs synced with main (#2439).

### Fixed
- Workflows: a step timeout aborts its executor, so a timed-out script step stops running (#2441).
- Env flags: `CRED_CHECK_DISABLE`, `OAUTH_KEEPALIVE_DISABLE` and `OAUTH_REFRESH_SWEEP_DISABLE` are parsed via `isEnvFlagEnabled` (#2467, #2468).
- Onboarding: agent volumes mount where the worker writes (#2474).
- Evals: docs-suggestion counts only real swarm-docs skill loads (#2473).
- Comb: keyboard-reachable row menus, an Enter-retry hint, and the full menu on Recent and Favorites (#2435).
- Docs: the cron example uses a supported code fence (#2477).

## [2.6.0] - 2026-10-26

### Added
- Workflows: `GET /api/workflow-runs/{id}/tree` returns a run with all its child runs (#2419); `fields=slim` on `GET /api/workflow-runs/{id}` and the `get-workflow-run` tool drops `run.context` and per-step inputs for cheap polling (#2418).
- Tasks: `GET /api/tasks` and the `get-tasks` tool filter by `workflowRunId` (#2417).
- Codex: route Codex through an OpenAI-compatible gateway with `CODEX_GATEWAY_BASE_URL` and `CODEX_GATEWAY_API_KEY`; the route wins over Codex OAuth and `OPENAI_API_KEY` (#2426).
- Credentials: list, add and remove single pool keys, with an instant key check (#2430).
- Sessions: Slack and chat source sections, source keys, and a backfill (#2408).
- Extensions: task creation hooks expose the Slack messages of the task (#2412).
- DB retention: opt-in `SCRIPT_RUNS_RETENTION_DAYS` prunes finished script runs; running, paused and keyed runs are kept (#2404).
- Comb: search, share links, audio and HTML preview, uploads (#2406); send any comment, bulk resolve, an In progress home, Recent and Favorites (#2420); a file menu, filters, search in the URL, agent-fs stars and asset comments (#2428).
- Skills: an `onboarding-qa` maintainer skill with install, ui and stack modes (#2362).

### Changed
- Worker image bumps amp and qwen (#2411, #2421).
- Evals: benchmark 1.0 published from the weekly run (#2414).
- Skills: researching skill retrieval guidance re-pinned (#2410).
- Docs: release notes for the week of 2026-10-26 (#2434), the launch video as the README hero (#2429, #2431), skill-write verification in the script guide (#2409), and TLA+ specs synced with main (#2413).

### Fixed
- Workflows: a sub-workflow step whose child run was deleted is not retried (#2433); run steps with equal `startedAt` are ordered by rowid (#2416).
- Credentials: each pool key is tested, re-tested on change, and Claude tokens are checked (#2422).
- Claude: workspace trust is seeded in the session HOME, not the host `~/.claude.json` (#2424).
- Onboarding: clean install and `/setup` flow for new users (#2405).
- Sessions: readable thread group labels and the phone filter button (#2423).
- Tests: the API spawn retries when its free port is taken (#2427).

## [2.5.4] - 2026-10-25

### Added
- Hooks: a one-time context-bound note for long worker sessions. When the latest main-thread request reaches `CONTEXT_BOUND_NOTE_TOKENS` (off by default), the agent is told once per task to finish the current step, store progress, and complete or defer. Claude gets it from the PostToolUse hook; Codex, pi, OpenCode, Amp and Claude Managed get it as mid-turn steering. It can be enabled per agent with an agent-scoped config row (#2401).
- Extensions: a blocked `pre.task.create` (or a rejected model/agent rewrite) emits `post.task.blocked` once per attempt, carrying the blocking extension, the attempt's origin and requester, and a scrubbed reason and description (#2402).
- Workflows: `POST /api/workflows` and `POST /api/workflows/{id}/trigger` take an optional `Idempotency-Key` header. Retries with the same key replay the original status and body instead of creating a second workflow or run (#2380).

### Changed
- Bun 1.4.4 for `packageManager` and every Dockerfile pin (fixes CVE-2026-111497) (#2397).
- Worker image bumps claude-code, acp, `@anthropic-ai/sdk`, amp, grok, goose and kiro (#2391, #2399).
- Prompts and seeded skills hand people the agent-fs live app link and create share links only when needed (#2400).
- Skills: vendored ai-toolbox skills re-synced to a1e33bc (#2389).

### Fixed
- Workflows: cancelling a run cancels its whole child-run tree (steps, tasks, pending approvals and queued retries) in one transaction, and nothing started mid-cancel can land inside the cancelled tree. Repeating the cancel finishes child runs still open (#2377).
- Workflows: a foreach agent-task item cut by a deploy drain gets the same one-shot retry as a plain agent-task node (#2370).
- Session logs are read in write order, so the resume preamble's tail returns the last N lines instead of interleaved flushes (#2383).
- Controller: the client detects a half-open socket and reconnects after a network cut longer than the API ping timeout (#2396).
- Worker: poll claims stop during shutdown (#2395).
- Docker runtime provider: deleting a runtime also removes its anonymous volumes (#2390).
- Config: a script run's token reads its own held secrets unmasked on the config list and by-id routes, matching `/api/config/resolved` (#2393).
- Dashboard: the Sessions header totals cost over the whole task chain, not only the root task (#2403); integrations with only advanced metadata no longer show as Configured, and Sessions copies inline env names (#2394).

## [2.5.3] - 2026-10-24

### Added
- Sessions: the sidebar source filter keeps an allowlist and shows only dashboard (`ui`) sessions by default; any other source, a new one included, stays off until ticked. `GET /api/sessions`, `GET /api/session-tree` and `POST /api/session-triage` take `showSource`; `hideSource` still works for older clients.
- Approvals: a `config` question type asks a person to set one swarm config key or secret on the dashboard. The card shows whether the key is already set, offers keep, replace or skip, and takes non-secret values from options. Secrets go straight into encrypted swarm config; the request, workflow output and follow-up task carry only `{ key, scope, isSecret, status, updatedAt }`. The `workflow-iterate` and `turso-interaction` skills now ask for missing keys with a `config` question instead of chat or the Secrets page.
- Extensions: `comms-adherence-gate` adds a plain-language dimension with its own `plainMode` (`off`, `shadow` or `enforce`, default `shadow`) and `plainThreshold` (default 0.25), and now also gates `slack-reply`, `slack-post`, `slack-start-thread` and `slack-update` on tasks the caller may post to, sharing the per-task block budget (#2360).
- Dashboard: sessions, lists and pop-overs pretty-print raw task prompts. Thread context, sibling-task and steering wrappers render as collapsed sections, Slack mentions show as @Name, and truncated list previews are repaired (#2373, #2376).

### Changed
- Worker image bumps opencode to 2.1.4, dsh to 0.2.1-rc.3, amp, and `@anthropic-ai/sdk` to ^1.2.0 (#2369).
- Docs: CHANGELOG.md is edited only in release PRs (#2382).

### Fixed
- Workflows: a sub-workflow step keeps one child run per invocation across crashes and retries. Recovery re-claims the orphaned step row, and the child is keyed by parent step and attempt (migration 236) (#2364).
- Chat SDK on Telegram: an addressed ask in a subscribed thread (mention, reply to the bot or DM) gets its 👀 or ⚡ reaction right away instead of at flush (#2368).
- Worker entrypoint: the GitLab git credential helper setup is idempotent, so a restart with several helper values for the origin no longer stops the entrypoint (#2372).
- Dashboard: the border beam stays a ring in Firefox instead of covering the whole card (#2371).
- Skills: `skill-search` finds the obvious skill for natural-language queries. English stopwords such as "a", "how" and "do" no longer match the whole catalog, and a second FTS5 index over name and description (migration 241, backfilled) adds its BM25 score three times over, so a long SKILL.md body no longer buries a name or description hit. A query of only stopwords uses the substring match.
- Sessions: Done holds through agent activity. A Done session came back to the Inbox on the next agent progress update; now it comes back only for a pending approval or a person's message created after it was marked Done.
- Sessions: a person's steering message (steer or queue) on any task in a Done session now returns it to the Inbox, like a new follow-up does. Agent and system steering, cancelled messages, and messages from before the Done mark keep it Done.

## [2.5.2] - 2026-10-23

### Added
- RBAC: `GET /api/rbac/roles`, `GET /api/users/{id}/roles` and `PUT /api/users/{id}/roles` let an operator or admin assign a person's RBAC role through the API, and a new read-only `viewer` role joins `admin` and `requester`. Everyone stays `admin` until reassigned; removing the last admin returns 409 (#2304).
- Sessions: the sessions list shows only sessions you started from a human channel or that were shared with you, with a Mine / All toggle for the rest. Workflow, schedule and system starts move behind All; access is unchanged (#2347).

### Changed
- Skills: `skill-search` ranks results by relevance. A new FTS5 index (migration 239, backfilled) scores name, description and content with BM25 weights 3, 2 and 1, and a skill whose name equals the query ranks first. Query words are OR-ed and quoted, so a skill matching only some words still appears and user text cannot inject FTS5 syntax. Queries with no whole-word hit still fall back to the old substring match.
- Chat SDK on Telegram: the ask shows its task state as one reaction that changes, 👀 when taken (⚡ for `!now`), then 👍 when the answer posts or 👎 for a failed or cancelled task. A steering message gets ✍ instead of the text acknowledgement; a channel can opt back into the text with `{ "textAcks": true }` in the KV namespace `integrations:chat:channel-settings`. A refused reaction (`400 REACTION_INVALID`) is logged and never blocks delivery. Slack, Discord and Teams through the Chat SDK keep the text acknowledgement (#2199).
- Chat SDK: Telegram answers reply to the message that asked, start with a `#<id8> · <agent>` task tag, fold long bodies behind a summary, and a deferral posts nothing until the real answer. `/start` no longer says "Unknown command" (#2203).
- Scripts: a script run with a real executing agent presents a short-lived session token bound to that agent instead of the swarm API key, revoked when the run ends. Runs with no real agent keep the API key (#2349).
- Worker image bumps claude-code to 2.1.309, codex to 0.164.0, copilot to 1.0.103, amp, and agent-browser to 0.39.2 (#2352, #2357).
- Dependencies: Next.js in `apps/templates-ui` and Next.js plus DOMPurify in `docs-site` move to patched versions, closing nine Dependabot alerts (#2358, #2359).
- Docs: the `heartbeat` TLA+ spec is synced with main (#2355), and a dreaming-v2 seed patch lets a review clear an evidence-only blocker when the code head is unchanged (#2351).

### Fixed
- Approvals: `POST /api/approval-requests` now posts the Slack card for each `slack` entry in `notifications` and stores its `messageTs`, the same card workflow approval steps send. Before, the route stored the targets and posted nothing. Slack targets need a lead agent caller (403 otherwise, the `slack-post` permission), channels shared with another org are skipped when `SLACK_BLOCK_EXTERNAL_CHANNELS` is on, and the card escapes the title. Email targets are still skipped (#2356).
- Worker image: Node is pinned to 22.23.4 and the build rejects runtime-version drift, so cached builds carry the pinned Node (#2348).
- CI: `scripts/check-codex-default-model.sh` reads the live Codex default model, checks `CODEX_VERSION` parity, and runs in CI; it had failed on every run since #1691 (#2353).

## [2.5.1] - 2026-10-23

### Fixed
- GitLab: `GITLAB_BOT_NAME` is read on every mention match instead of at module load, so a name stored in swarm config applies and survives config reloads. Closing or merging an MR now cancels every active task for it, including note tasks, and an MR or issue close only cancels tasks for that entity, not an issue or MR that shares its number (#2343).

## [2.5.0] - 2026-10-22

### Added
- Bitbucket Cloud: `POST /api/bitbucket/webhook` verifies the `X-Hub-Signature` HMAC and turns a bot mention or review request on a pull request into a lead task; a merge or decline cancels it. Workers clone and push through a `bitbucket.org` credential helper and link the PRs they open. Configure with `BITBUCKET_WEBHOOK_SECRET` and `BITBUCKET_TOKEN`; Data Center, Issues and reactions are not supported (#2339).

### Changed
- pi: the pins move to 1.4.0, which queues codemode scripts for a free worker instead of refusing them, so the adapter drops its retry-on-refusal loop. Only agents with `PI_CODEMODE=true` are affected (#2334).
- Worker image bumps claude-code to 2.1.308, `@anthropic-ai/sdk` to ^1.1.0 (claude-managed), opencode to 2.1.3, copilot to 1.0.102, grok to 1.0.67, plus qwen, kiro, amp and `@agentclientprotocol/sdk` (#2333, #2341).
- Slack: the user allowlist gate delegates to `checkUserAccess`, so the production gate and its tested implementation cannot drift. Behavior is unchanged (#2328).
- Docs: self-host docs point to `docker-compose.example.yml` as the reference deployment with its full agent roster (#2340), dreaming-v2 seed skill patches for `work-on-task` and `slack-interaction` (#2332), and the `heartbeat` and `workflows` TLA+ specs synced with main (#2335).

### Fixed
- MCP docs: generated `MCP.md` keeps the seven app-row tools it used to drop (#2331).
- Tests: the shared preload clears inherited worker settings (Slack rendering, links, organization defaults), so root tests no longer depend on the container they run in (#2327).
- CI: nightly coverage runs each test file in its own Bun process and merges the LCOV output (#2326).

## [2.4.6] - 2026-10-22

### Added
- Workflows: the run page groups `foreach` child rows by item, counts only each item's latest attempt, shows queued and running-vs-cap counts plus the effective failure policy, and lists earlier attempts behind a disclosure. The graph dedupes to latest attempts too (#2317).
- Workflows: a `foreach` body can be any registered executor except `foreach`. A `sub-workflow` body runs one child workflow per item, an instant body (`script`, `swarm-script`, ...) runs once per item against its own timeout, and approval, wait and child-run items close the join through the same settle path. Each child step records the body's real node type, and the recovery sweep restarts queued or orphaned items (#2029).
- Workflows: `foreach` takes `concurrency` (items in flight, held across restarts) and `failurePolicy` (`fail-fast` or `collect-outcomes`, defaulting from `onNodeFailure`). Fail-fast cancels queued items and lets in-flight ones finish. `retry-workflow-run` on a failed fan-out reruns only the failed and cancelled items as new attempts, so a `sub-workflow` item gets a new child run and completed items keep their output (#2029).

### Changed
- Worker boot: a new `GET /api/agents/{id}/skills/bundle` returns every installed and enabled skill with its bundled files and signature, so a worker syncs its skill tree in two calls instead of one per file. System-prompt template renders are cached for the boot window only. Together these remove most of the roughly 89 sequential calls a worker made before its first poll (about 44 for skill sync, about 20 for repeated template renders). Older servers fall back to the per-file path (#2306).
- MCP: the `script-delete` description now says it permanently removes the script and all its versions (#2325).

### Fixed
- Telegram: a line that starts with `#123` or `#tag` is no longer rendered as a heading; only CommonMark headings (`# Title`) stay headings, and fenced code is left alone (#2323).
- Telegram: a reply to a bot message that starts a supergroup reply chain now reaches the gate. The adapter mistook it for a forum topic root; only `is_topic_message` marks a topic now (#2324).

## [2.4.5] - 2026-10-21

### Added
- Chat SDK: `chat-reply`, `chat-post` and the result relay send files back to the chat thread (#2202).
- Chat SDK: each chat task records who asked and where, and a Telegram group reaches the swarm only when a message is meant for the bot (#2205).
- Chat SDK: voice notes land as transcripts in the task text, and a Telegram file too large to fetch gets a "too large" reply instead of failing silently (#2206).
- Apps: the page catalog adds a `NumberInput` control, `defaultValue` on `Select`, and an opt-in `fill` prop on `Stack` and `Split` (#2310).
- Apps: the page catalog adds a `CardGrid` (one card per row, with a click chain), and a `Table` column can combine row fields with a `{{field}}` template (#2319).
- Apps: the page catalog adds a `Tree` component, a collapsible outline of a `{ root, elements }` value; clicking a row writes its key to `/ui/<id>/value` (#2315).
- Transcription: audio shared with the Slack bot (voice clips included) and audio attached or recorded (new mic button) in the dashboard's session composer get a `[Transcript of <file>]` block in the task text, through the same config as Chat SDK voice notes. Without `TRANSCRIPTION_API_KEY`, transcription reuses an existing `ELEVENLABS_API_KEY`, `OPENAI_API_KEY` or `GROQ_API_KEY`, in that order, and sends it only to that provider's own endpoint; Groq is a new provider. A **Transcription** card under Settings → Integrations sets provider, key, base URL and model and shows the active provider; the `TRANSCRIPTION_*` keys left the Configuration page. Session follow-ups with attachments are now created as drafts until their uploads settle (#2309).
- SystemOne: `SYSTEM_ONE_DEFAULT_PROVIDER` (Settings → Configuration) picks the decision host for a `system-one-decision` node or `system-one-decide` call that names none, read at each run. Unset stays `typesafe`; setting `cloudflare` runs those nodes on Clef with no workflow edit, and the node card shows the effective provider and model (#2301).
- Heartbeat: the built-in `heartbeat-jev-gate` runs on Clef (`provider: cloudflare`) with a replay-measured threshold of 0.2, and turns on by default with only `CLOUDFLARE_API_TOKEN` (or `CLOUDFLARE_API_KEY`) and `CLOUDFLARE_ACCOUNT_ID` set. `auto` still prefers Jev, and both this gate and `slack-reply-gate` move on to the next provider when the server refuses OpenRouter behind an `OPENROUTER_BASE_URL` gateway (#2301).

### Changed
- Extensions: `slack-reply-gate` 1.3.0 makes its decision through the server's `system-one-decide` tool instead of its own TypeSafe and OpenRouter client, so it can use Clef and every other SystemOne host. Its `apiKey` config field is removed; store the key as a global secret (#2301).
- MCP: `@modelcontextprotocol/sdk` moves to 1.32.1 (Dependabot alerts 221-224). `/mcp` and `/mcp-user` reject a body over 4 MiB with a 413 JSON-RPC error before parsing, and both servers cap tool input at 25,000 elements (#2312).
- Worker image bumps claude-code to 2.1.306, opencode to 2.1.2, Cursor SDK to 1.0.40, gemini to 0.65.0, Copilot CLI to 1.0.101, kiro to 2.33.0 and amp to 0.0.1792584044-g15483c, plus `@anthropic-ai/sdk` (#2307, #2318).
- Docs: a PR review playbook at `/docs/playbooks/pr-review` (#2320), dreaming-v2 seed skill patches (#2305), and the `heartbeat` and `workflows` TLA+ specs synced with main (#2308).

### Fixed
- Memory: task completion memories are chunked like `memory-store`, so a long output gets a vector for every chunk. Search keeps the best chunk per task and widens its candidate window so one task's chunks cannot crowd out other matches. A repeat write for a task replaces its earlier chunks in one transaction. The chunker no longer drops markdown sections under 50 characters; it packs them into shared chunks. The embedding provider cuts any input over the model's token cap, and one oversized input no longer fails its whole batch, so the boot backfill now fills rows it used to leave without a vector (#2302).
- Codex: session instructions stay out of the worktree's `AGENTS.md`, so an active session no longer leaves the repo dirty and blocks sync and publication (#2298).
- Scripts: `ctx.step.agentTask(label, { dependsOn })` keeps `dependsOn`, so the step's task waits for its dependency instead of starting at once (#2313).
- Pages: each page gets its own session cookie (`page_session_<pageId>`), so opening a second page no longer breaks the first tab with 403 "page-session cookie scoped to a different page id", and its `/@swarm/api/*` calls no longer run as the newest page. The browser SDK names its page in `X-Swarm-Page-Id`; the proxy falls back to a same-host `/p/<id>` Referer, and the legacy `page_session` cookie still works for its own page (#2311).

## [2.4.4] - 2026-10-21

### Added
- Auth: agent-bound worker tokens. `agent-swarm worker-token create|rotate|revoke` and `POST`/`DELETE /api/agents/{id}/token` (plus `.../token/rotate`) mint a token that acts only as its agent, so a worker no longer runs on the operator's swarm API key. The new `agent.token.manage` permission gates it, and rotating or revoking a token expires the child task tokens it minted (#2099).
- Workflows: a `system-one-extraction` node returns typed per-field values (text, numbers, dates, durations, lists, estimates) with calibrated uncertainty. It shares one System One provider registry with `system-one-decision`, and Cloudflare falls back to `CLOUDFLARE_API_KEY` when `CLOUDFLARE_API_TOKEN` is unset (#2290).
- Apps: `app.action` accepts an optional `parentTaskId` that chains a task action under an existing task, and a `$chain` action-param sentinel resolves values from chain scope (#2292).

### Changed
- ACP: the adapter moves to `@agentclientprotocol/sdk` 2.0.0 and its client app API. It imports the `/unstable` entry point, so turn `usage` still reaches cost rows. The wire protocol stays ACP v1.
- Worker image bumps opencode to 2.1.1 and amp to 0.0.1792506219-g025e7e (#2295); the UI image moves to `nginx-unprivileged` 1.31.6 (#2299).

### Fixed
- Codex OAuth: the keep-warm sweep refreshes pool slots at 5 days instead of 7, and `CODEX_OAUTH_KEEP_WARM_MAX_AGE_HOURS` sets the age, so a ChatGPT session that ends before day 7 gets a refresh first (#2296).
- Heartbeat: the checklist gate counts an `MM-DD` date as due only when it is a bare token, so a line carrying a full date such as a `2026-10-20T09:30Z` timestamp no longer counts as a due item (#2293).

## [2.4.3] - 2026-10-20

### Changed
- Worker image bumps claude-code to 2.1.304, amp to 0.0.1792470027-g8c393d and Copilot CLI to 1.0.100 (#2284).
- Docs: live-app follow-up edits get safeguards that preserve control numbers and verify fresh screenshots (#2282); the TLA+ heartbeat and workflows specs match main again (#2285).

### Fixed
- Skills: `code-quality` no longer tells reviewers to run the `review-post-gate` and `pr-review-ledger-write` scripts, which no release seeds, so PR reviews finish on every deployment. A new test fails when a shipped skill names a script the release does not seed (#2287).
- GitHub: boolean configuration flags honor `FALSE`, `False`, `0` and surrounding whitespace, so disabling cancellation or no-op approval skipping takes effect (#2281).
- Harness: every harness reads `SKIP_SESSION_SUMMARY` the same way; `0` or `false` no longer skips the summary and codex honors `true` (#2283).

## [2.4.2] - 2026-10-19

### Added
- Apps: models can declare a `json` column that stores any JSON value natively, up to an operator-set limit (256 KB by default) (#2184).
- UI: an experimental task lineage view shows a task's whole tree, ancestors and descendants, with who started whom (#2274).
- UI: JSON task output renders as a collapsible tree with per-key copy in the session view and task sheet (#2277).

### Changed
- Worker image bumps amp to 0.0.1792411243-gb8cffc and qwen-code to 0.25.3 (#2271); agent-fs pins move to 0.18.5 (#2272).
- Docs: env reference links point to the published page (#2278).

### Fixed
- Telemetry: git checkouts and worktrees default to the development environment, preventing local restarts from appearing as new production installs (#2276).
- Tasks: human REST follow-ups no longer inherit a worker's output schema (#2275).
- Status: the harness badge stays green while each provider's latest live test passed (#2270).
- UI: the Agents grid keeps Model visible at compact widths (#2273).

## [2.4.1] - 2026-10-19

### Added
- Apps: agents and scripts can write app rows and run app actions through MCP tools and `ctx.swarm` (#2253).
- UI: telemetry surfaces ask for company context (org name, website, team size, use case, referral, job function, contact email), with a peer benchmark and a fix-in-place setup badge (#2254).
- Hooks: `gh pr create` on a configured repo is blocked until the PR body carries the PR room line (#2252).

### Changed
- Ranking: **Get ranked** alone lists the install at the next hourly refresh; no `community/ranking` PR into this repo is needed (#2259). The telemetry contract pin points at the merged proxy commit (#2260).
- Worker image bumps claude-code to 2.1.303 and amp to 0.0.1792368068-g91990d (#2258).
- Docs: release notes for the week of 2026-10-19 (#2255); the workflow retry tool says it resumes the failed run and can repeat the failed node's side effects (#2261).

### Fixed
- Workflows: an `agent-task` step cut by a deploy is re-dispatched once instead of failing the run or completing on a `[FAILED: ...]` stub (#2262).
- Workflows: a crash after a wait resolves no longer strands the run; recovery completes the saved resolution (#2257).

## [2.4.0] - 2026-10-19

### Added
- Ranking: opt-in public install ranking on agent-swarm.dev/ranking. Admins click **Get ranked** in Settings → Configuration → Branding (requires telemetry plus org name and website), which sets `PUBLIC_RANKING_ENABLED`, stores the `telemetry_ranking` listing and sends `ranking.opted_in`; workers then send `ranking.usage` token counts. An install is listed once a `community/ranking/<domain>.json` PR merges, checked by the new Ranking entry workflow. New `/api/ranking` routes (#2248).
- Apps: script actions receive a server-stamped `caller` that input cannot override; swarm-key callers with a registered `X-Agent-ID` are recorded as `agent:<id>` (#2251).

### Changed
- Worker image bumps amp to 0.0.1792324855-g9c86a5 (#2246).

### Fixed
- Slack: `slack-start-thread`, `slack-post` and `slack-read` resolve a user id through `conversations.open` to the bot's own DM, so posts and reads no longer fail with `channel_not_found` and replies reach the bot (#2250).
- Slack: default message blocks from `slack-post`, `slack-reply`, `slack-update` and `slack-start-thread` split at Slack's 3,000-char section limit instead of failing with `invalid_blocks`, and splits keep emoji surrogate pairs whole (#2245).

## [2.3.0] - 2026-10-18

### Added
- API: inbox items can move their read cursor back (mark unread), bulk inbox state updates in one call, and task key moves no longer bump task activity or lock key moves across namespaces (#2243).

### Changed
- Skills: dreaming-v2 seed patches for script, review and page QA lessons (#2230).
- agent-fs pins bumped to 0.18.4 and `@desplega.ai/agent-fs-just-bash` to 0.18.2; worker image bumps amp (#2240, #2234, #2231).
- Evals: benchmark 1.0 published from the weekly run (#2233).
- Docs: heartbeat spec synced with #2217 and #2226 (#2235).

### Fixed
- Heartbeat: reported failures are tracked with checklist receipts, so shown failures stop reappearing as new (#2232).
- UI: grids hide low-priority columns when too narrow (#2236); Settings and Usage side rails show from `lg` (#2239); the Approvals list picks its table layout by its own width (#2237); the workflow canvas and inspector stay inside the viewport (#2238); config descriptions stay on one line and debug results get room (#2242); the API keys rate-limit column no longer triggers AG Grid warning #48 (#2241).

## [2.2.0] - 2026-10-18

### Added
- Scripts: quickjs host-side fetches pass an egress guard (resolved addresses and every redirect hop; `SCRIPT_EGRESS_ALLOWLIST`, `SCRIPT_EGRESS_ALLOW_PRIVATE`), and the host bearer for `ctx.swarm` calls stays host-only (#2114).
- Scripts: `ctx.fs` and `ctx.sh` give each run a virtual filesystem with `/afs` mapped to the agent's default agent-fs drive (#2198).
- Heartbeat: an unset `HEARTBEAT_CHECKLIST_GATE_SCRIPT` runs the seeded `heartbeat-jev-gate` in shadow mode when a global Jev key exists (`HEARTBEAT_JEV_GATE_PROVIDER` picks the key); the Lead HEARTBEAT.md template and runbook seed ship tracked-item hygiene (#2226).
- Skills: `code-quality` gains a short review format, a post gate and a rules file (#2224).

### Changed
- Bun bumped to 1.4.3; type checking uses the built-in `bun check` (#2221).
- pi bumped to 1.3.0; the codemode tool retries pi's worker-cap refusal with backoff (#2214).
- agent-fs pins bumped to 0.17.5 and 0.18.2; worker image bumps for claude-code, opencode, dsh, cursor, amp, grok, goose and kiro (#2213, #2228, #2212, #2223).
- Docs: heartbeat spec synced (#2216).

### Fixed
- Providers: `CONTEXT_MODE_DISABLED` also disables the installed context-mode plugin on Claude and Codex, not only its MCP server (#2227).
- Steering: delivered but unaccepted steers carry into successor tasks (#2217).
- Claude: input stays open while a backgrounded subagent is still running (#2218).
- Users: MCP comms preferences merge per key (#2222).
- agent-fs: uploads preserve file metadata and infer UTF-8 sizes for strings (#2220).
- OpenCode: native skill names are recorded (#2215).
- Secrets: the stored secret sweep reruns after the padded credential rule change (#2210).
- Audits: seeded failure audits include heartbeat-tagged tasks (#2225).

## [2.1.0] - 2026-10-17

### Added
- Model profiles: a named harness + model + effort that Lead picks per task (`send-task` / `task-action` `profile`) or sets as an agent default; resolved at claim. New `list-model-profiles` tool, operator-only profile API, and a migration that turns each `MODEL_OVERRIDE` into a profile (#2163).
- Heartbeat: seeded `heartbeat-jev-gate` script for `HEARTBEAT_CHECKLIST_GATE_SCRIPT` skips checklist ticks with nothing to do; `request-human-input` gains `detached` (#2182).
- Azure DevOps: opt-in work item state transitions (`AZURE_DEVOPS_WORKITEM_STATE_STARTED` / `_DONE`) and workflow triggers (#2169).
- Slack: `SLACK_STATUS_ICON_COMPLETED` sets the "done" glyph in thread text (#2207).
- Scripts: quickjs runtime gains URL, TextEncoder/TextDecoder, `setInterval`, crypto and non-string fetch bodies, plus a compat lint at upsert (#2115).
- Workflows: raw-llm nodes route registry-provider models like `nan/*` to their own endpoint (#2189).
- AgentMail: inbox and sender filters accept full addresses (#2191).
- Extensions: `comms-adherence-gate` ships as a catalog template; the UI shows extensions as cards with a details sheet (#2195, #2196).

### Changed
- agent-fs pins bumped to 0.16.4, 0.17.0 and 0.17.3; worker image bumps for claude-code, codex, opencode, amp, grok, qwen, acp, dsh and anthropic-sdk (#2188, #2208, #2179, #2190).
- Docs: heartbeat spec synced (#2181).

### Fixed
- Scheduler: deferred-task ceilings honour extension hooks (#2194).
- Slack: a buffer flush blocked by a pre-task-create hook is handled cleanly (#2109).
- Pi: per-call context usage is reported as progress, not compaction (#2183).
- Scripts: `extract-args-schema` zod shims are staged outside the cwd snapshot (#2185).
- Pages: keys typed in the feedback overlay no longer reach page scripts (#2187).
- CI: stale-branch migration checks compare against the base ref; migration tests get more time under shard load (#2197, #2204).

## [2.0.0] - 2026-10-16

### Removed
- **Breaking:** PM2, the service registry and the artifacts feature. Gone: the `agent-swarm artifact` command, the `register-service`, `unregister-service`, `list-services` and `update-service-status` tools, `GET /ecosystem`, `GET /api/services`, the script SDK `service_*` methods, the `services` capability and the dashboard Services page. Pages and apps replace them. A leftover `services` entry in `CAPABILITIES` is now ignored, and the seeded `artifacts` skill is retired unless a user edited it (#2147).

### Added
- Chat SDK channel: Telegram, Slack, Teams and Discord adapters, with `chat-post`, `chat-reply`, `chat-read-thread`, `chat-open-dm` and `register-chat-channel` tools, configured through `CHAT_SDK_ENABLED` and `CHAT_SDK_ADAPTERS` (#2125).
- Vercel AI Gateway (Token Pass) with the full chat catalog and a fixed endpoint (#2176).
- NaN and Helmcode as OpenAI-compatible providers on pi and opencode (#2172).
- Config: per-row `exportToEnv` flag decides which config rows reach agent env, so secrets stay out of agent shells by default (#2156).
- UI: Sessions turns and transcript render with a ported shadcn Trace; mermaid diagrams and frontmatter tables render in Comb; wider secrets dialogs with edit and formatted JSON; devin in the harness picker (#2162, #2160, #2159, #2157).
- `email-domain-health` seeded skill and playbook (#2170).

### Changed
- The system prompt stays byte-identical across an agent's sessions, so provider prompt caching hits (#2171).
- CI runs unit tests in 4 shards and logs runner memory on failure (#2174).
- agent-fs pins bumped to 0.16.3; worker image bumps for claude-code, anthropic sdk, amp, copilot, kiro and dsh (#2173, #2154, #2167).
- Docs: Open Oncall replication guide, Jev image inputs and costs, Gmail sender guidance, heartbeat spec sync (#2177, #2161, #2152, #2155).

### Fixed
- Scripts: `ctx.swarm.config.get` returns the invoking agent's config instead of `undefined` (#2168).
- Scripts: the SDK defaults respect the API `PORT` (#2166).
- DB: boot re-runs when `initDb` fails after opening, instead of reusing a half-booted handle (#2175).
- Models: tasks record the effort they ran at, and re-runs stop replaying the previous model (#2158).
- Pricing: Sonnet 5.5 cache reads seeded at $0.10, and Claude thinking tokens recorded (#2165).
- Pages read `MAX(version)` instead of every snapshot; a GitHub comment that creates no task logs why (#2164).
- Skills: `skill-get` resolves agent-owned swarm skills by name (#2151).
- HTTP: loopback origins on any port are allowed in local development (#2137).

## [1.173.0] - 2026-10-15

### Added
- Azure DevOps: Azure Boards work items assigned to the bot or mentioning it create a linked swarm task, with tracker sync (#2119).
- Slack: `SLACK_BLOCK_EXTERNAL_CHANNELS` keeps the bot out of external Slack Connect channels, with inbound and outbound guards, auto-leave and alerts. Off by default (#2143).
- Scripts: SQL script connections run bounded, read-only Postgres queries while the DSN stays on the server (#2139).
- Apps catalog: Table on a shared `ListView` layer with icons; status, feedback, loader and motion components; searchable and multi Select (#2130, #2131, #2132).
- `qa-loom` seeded skill for narrated QA recordings of UI PRs (#2127).

### Changed
- Worker image bumps for opencode, dsh, amp, claude-code, gemini, copilot, kiro and agent-browser 0.39.1 (#2122, #2124, #2142).
- Docs: dsh provider auth and a harness configuration reference (#2129).
- CODEOWNERS no longer auto-requests reviews on every PR (#2141).
- `dreaming-v2` skill seed patches (#2121).

### Fixed
- Compiled binaries read `NODE_ENV` at runtime, so production keeps blocking private and plain-HTTP MCP and script-connection URLs (#2138).
- Slack: re-deferring reuses one waiting card, and duplicate pending watchers from the same agent are rejected (#2136).
- Slack: worker deferred wakes no longer post outcome cards to human threads (#2140).
- OpenCode on OpenRouter records the billed `usage.cost` and counts reasoning tokens as output (#2126).
- Claude sessions load the agent's `CLAUDE.md` once instead of twice (#2123).
- UI: wider app drawers on desktop, and the app detail header fits a phone screen (#2148, #2134).

## [1.172.0] - 2026-10-14

### Added
- OpenCode harness runs OpenCode 2.0 in-process through `@opencode/sdk`, replacing the old `plugin/opencode-plugins` plugin (#2112).
- Scripts can import `zod/mini` alongside `zod` for smaller `quickjs` bundles (#2111).

### Changed
- Worker image bumps for pi, amp, grok, copilot and kiro (#2108, #2110).
- `heartbeat-runbook` skill seed patches (#2106).

### Fixed
- GitHub: review state is read with `GITHUB_TOKEN` when there is no App installation (#2107).
- Slack: continuation and result links carry labels (#2118).

## [1.171.1] - 2026-10-13

### Changed
- amp bumped in the worker image (#2103).

### Fixed
- Dashboard: the organization-name prompt is asked once, and `notifyUs` drops `install_id` when telemetry is off (#2104).

## [1.171.0] - 2026-10-12

1.170.0 was bumped on `main` but never published (no tag, npm package or GitHub release), so this release ships the 1.170.0 changes below as well.

### Added
- Dashboard: a one-tap 0-10 feedback card shown to admins at a moment of success or friction, then once a quarter (#2080).
- Dashboard: admins can set a company website that brands the dashboard, opt in to a revocable "used by" logo listing, and turn telemetry on from a banner without a restart (#2081).
- Dashboard: a fleet benchmark card on Home that compares the swarm with similar swarms, its API route, and the Slack Connect channel offered as a perk (#2086).
- Dashboard: `catppuccin` (Latte light / Mocha dark) classic theme preset for the dashboard and app canvases (#2100).
- Telemetry: pop-up impression and bell events are sent as catalogued events through the API, and the bell card drops "I already have one" (#2079).

### Changed
- agent-fs bumped to 0.16.1 (#2091); amp bumped in the worker image (#2092).
- Docs: TLA+ specs synced with main (heartbeat, workflows) (#2093), the review skill sweeps repeated findings across the whole PR diff (#2089), and release notes for the week of 2026-10-12 (#2101).

### Fixed
- Dashboard: the org-name prompt remembers "Later" per session, shows only to admins, and appears once per page load (#2076).
- Integrations: `LINEAR_ENABLED` and `JIRA_ENABLED` are parsed with the shared env-flag parser (#2096); so is `CONTEXT_MODE_DISABLED` (#2097).
- pi: swarm MCP setup is retried before its tools are dropped (#2090).
- Tests: Slack attachment URL environment is isolated per test (#2088).

## [1.170.0] - 2026-10-12

### Added
- Runtime pools (beta, `RUNTIME_POOLS_ENABLED`): push-based, on-demand workers that the API starts through Docker or E2B controllers, with push or poll delivery, an `agent-swarm controller` command for remote controllers, and `runtime-pool-*` / `runtime-controller-list` MCP tools (#2045).
- Install: a one-shot self-host installer (`curl -fsSL .../install.sh | bash`) that checks Docker, installs Bun, runs `onboard --yes` and prints the `/setup` link. `onboard --yes` no longer fails without a harness credential (#2064).
- ACP: qwen, kiro and goose target presets (#2067).
- Dashboard: skill usage and adoption views (#2068), and descriptions of what sub-workflow and system-one-decision nodes do (#2077).

### Changed
- Worker image: opencode 1.19.0 and amp bumps (#2055, #2061); agent-fs 0.15.4 then 0.16.0 (#2057, #2063).
- Tests: shorter wall time for the five slowest unit-test files, and runner headroom for the scrubber's escaped-JSON scan (#2065, #2062).
- Docs: onboarding docs aligned with main, TLA+ specs synced, and dreaming-v2 skill seed patches (#2060, #2059, #2051).

### Fixed
- Tasks: resumes and reboot retries keep the parent's model pin, including an explicit model alias that fell back next to a tier (#2052, #2053).
- Skills: Codex shell skill reads are counted, and ambiguous shell skill reads are rejected (#2066, #2069).
- Telemetry: harness-session and test API boots are tagged as test installs (#2070).
- Evals: a scheduled run cut by a service redeploy resumes (#2056).
- Dashboard: favorites are per dashboard user and the star never opens the row (#2049); the explicit-model CLI fallback model source is labelled (#2054).

## [1.169.0] - 2026-10-11

### Added
- Workflows: a `sub-workflow` node runs another workflow as a child run with explicit `inputs`, waits for it to finish, and outputs its node outputs (#2030).
- Heartbeat: `HEARTBEAT_CHECKLIST_GATE_SCRIPT` runs a global script before each recurring Lead checklist task. In `enforce` mode (`HEARTBEAT_CHECKLIST_GATE_MODE`) a quiet verdict skips the tick; the default `shadow` mode only tags the task (#2033).
- Pages: an in-page feedback overlay lets a viewer comment on page elements and send the batch to the Lead as one task (`POST /api/pages/:id/feedback`) (#2039).
- Slack: a durable inbound receipt store with explicit dispatch outcomes, plus `GET /api/slack/inbound/diagnostics` for operators. Socket Mode ingress is unchanged (#1606).
- Scripts: `SCRIPT_QUICKJS_POOL_SIZE` sets the QuickJS worker pool size (default 4, 1 to 32) (#2037).
- Evals: nightly canary and weekly matrix presets with a regression check, automatic reruns and one Slack summary per run (#1768), plus a read-only `GET /api/runs/:id/publish-bundle` endpoint for the weekly benchmark publish (#2046).

### Changed
- CI: vendored anti-slop Oxlint rules, with a first subset gated in CI (#2038).
- Worker image: claude-code, codex, copilot, amp, acp and anthropic-sdk bumped (#2034, #2040); agent-browser bumped to 0.39.0 (#2035).
- Docs: heartbeat spec sync, dreaming-v2 skill seed patches, and design notes on a computer primitive, team-scoped privacy and the swarm building-block ontology (#2032, #2036, #2042, #2043, #2044).

### Fixed
- Evals: the nightly canary cost cap is sized from measured cost, and a run stopped by the cap still gets its summary (#2041).

## [1.168.0] - 2026-10-10

### Added
- Extensions: `slack-reply-gate` ships as a catalog template. It asks Jev (TypeSafe or OpenRouter) whether Lead should answer a Slack thread follow-up, defaults to shadow mode, and fails open (#2023).
- Script connections: hard delete through the `delete` action on the `script-connections` MCP tool, `DELETE /api/script-connections/{id}`, and a confirm-gated button on `/connections`. It also removes the inline secret the connection minted (#2020).
- Dashboard: the `SCRIPT_EXECUTOR` setting (`native` or `quickjs`) is selectable on the configuration page (#2004).

### Changed
- agent-fs bumped to 0.15.3.
- Worker image: dsh, amp, claude-code, codex, copilot and grok bumped (#2007, #2022).
- Docs: dreaming-v2 skill seed patches (#2006).

### Fixed
- Heartbeat: a Claude session waiting on a background task keeps its heartbeat live instead of going stale after 15 minutes (#2017).
- Scheduler: a script schedule records a `script_runs` row for each fire (#2021).
- send-task: a script can send a task to its own agent (#2019).
- UI: the page detail view fits a phone screen (#2018).

## [1.167.0] - 2026-10-09

### Added
- MCP: an optional `SWARM_ENABLED_TOOLS` allowlist that exposes exactly the listed tools to agent sessions (#1989).
- OpenRouter: requests sent straight to openrouter.ai carry Agent Swarm app attribution headers across every harness and internal caller; opt out with `OPENROUTER_APP_ATTRIBUTION=false` (#1995, #1996).
- Heartbeat: a clean boot no longer creates the Lead boot-triage task; `HEARTBEAT_BOOT_TRIAGE_ALWAYS=true` restores it (#1973).
- CI: unit test durations and flakes are tracked per CI run (#1986).

### Changed
- agent-fs bumped to 0.15.2 (#2001).
- Worker image: pi, amp, gemini and the Anthropic SDK bumped (#1971, #1997).
- Dependencies: vulnerable root, docs-site and templates-ui dependencies bumped (#1976, #1977, #1978).
- Vercel skips unrelated builds and templates previews (#1980).
- Docs: TLA+ specs synced with main and extended for boot triage and workflow replay writes (#1975, #1982, #1991); dreaming-v2 skill seed patches (#1972).

### Fixed
- Hooks: Claude hook blocks are the only stdout of their event, so Claude Code parses them (#1999).
- pi: extension nudges reach the model through `pi.sendMessage` (#2000).
- Models: harness family checks accept dated Claude ids (#2002).
- Pricing: Claude Haiku 5.5 rates are seeded (#1993) and amp's dated snapshot ids collapse before the refresh insert (#1994).
- Codex: the context gauge reports the latest request, not the turn total (#1988); OAuth refresh and expiry timestamps are separate (#1983).
- ACP: target configuration is validated before claiming tasks (#1981) and the opencode target honors the OpenRouter gateway (#1992).
- UI: approval code blocks and inline images render cleanly (#1979).
- Docker builds retry transient Bun installs (#1984).
- CI: Merge Gate runs for model package changes (#2003).
- Tests: the ACP token-revoke test waits before closing the stub server (#1974).

## [1.166.0] - 2026-10-08

### Added
- ACP: a `copilot` ACP target that runs GitHub Copilot CLI (`copilot --acp`), with subscription-token or BYOK provider auth; the full worker image ships it pinned (#1957).
- Scripts: an opt-in `quickjs` script executor (`SCRIPT_EXECUTOR=quickjs`) that runs scripts in QuickJS (WASM) inside a worker-thread pool (#1951).
- Secrets: a central secret registry with a combined known-value matcher (#1918).
- Secret scrubbing: a vendored gitleaks rule set with a keyword prefilter and corpus test (#1922).
- DB: a `ScrubbedText` write contract and a TEXT-column classification check (#1923).

### Changed
- Worker image: claude-code, codex, cursor, amp and the Anthropic SDK bumped (#1967).
- Maintenance: a versioned retro-sweep scrubs logs, memory, tasks, events and workflow steps (#1917).
- Tests: a canary sweep checks every table and stdout for leaked secrets (#1928).

### Fixed
- DB: event payloads (#1924), script run args, output and errors (#1925), workflow run and step payloads (#1926), and memory, messages, approvals, schedules and task text (#1927) are scrubbed at write.
- `db-query`: credential tables are denied and the HTTP route is scrubbed (#1915).
- Extension SDK bundler: the QuickJS worker is typechecked (#1969).
- Docs: empty `LINEAR_ALLOWED_STATES` closes the Linear gate (#1965).
- Tests: the adversarial scrubber timing guard is de-flaked (#1966).

## [1.165.0] - 2026-10-07

### Added
- Users: one-click Connect to ChatGPT via single-use connector codes (#1903).
- Dashboard: the `/connect` confirm step renders inline instead of in a dialog (#1944).
- Docker: the dashboard is published as an nginx image (#1943).
- ACP: a `gemini` ACP target that runs `gemini --acp` (#1956).
- Workflows: OpenAI and Cloudflare clef providers for `system-one-decision` (#1945).
- Logging: a process-wide console scrub at API and worker boot (#1921).
- Repo: a show-me PR template with review map, risk and swarm provenance (#1937).

### Changed
- Pages: page sessions run under a guest principal (#1955).
- CI: the merge queue skips the image load, typechecks with tsgo, and `bun run check` is the local inner loop (#1920); the HOL plugin scanner workflow is removed (#1950).
- Worker image: amp re-pinned (#1931); dashboard image base `nginxinc/nginx-unprivileged` bumped (#1946).
- Skills: vendored ai-toolbox skills re-synced to 77abe63 (#1942).
- Docs: heartbeat spec synced (#1933).
- Tests: Anthropic credentials are dropped from the test env (#1954).

### Fixed
- Credentials: pi and opencode presence-only credentials are honored (#1960).
- MCP: tool results get a per-channel budget, spills carry a shape summary, and `kv-get` gains views (#1949).
- Integrations: `*_DISABLE` flags use the shared env-flag parser (#1948).
- Secret scrubbing: bare and case-insensitive keys, structured key-context rules, PEM blocks and URL credentials (#1916); Slack and WhatsApp sends are scrubbed at the client (#1919).
- Scripts: background runs and codex keep-warm call back through the internal base URL (#1935).
- Skills: Jira and Linear use OAuth bindings (#1929).
- PR body check: fence and HTML comment state are tracked before the Swarm provenance section (#1938).
- Dashboard: self-hosted support links are shown (#1936).
- Heartbeat: every terminal status is excluded from deduplication (#1909).

## [1.164.1] - 2026-10-07

### Changed
- CI: gitleaks secret scanning runs in the merge gate and as a prek hook (#1910).
- Worker image: claude-code 2.1.289 -> 2.1.292 (Agent SDK 0.3.292), opencode 1.18.35, pi 1.0.4 and re-pinned amp CLI builds (#1890, #1893, #1901, #1905).
- Docs: ACP bearer auth and harness default corrected in DEPLOYMENT.md (#1895); heartbeat spec synced (#1891); local embedding model spike notes (#1900).

### Fixed
- Secret scrubbing: HTTP error response bodies (#1911), task completion memory, terminal events and cancel reasons (#1912), business-use payloads and OTel attributes (#1914), the Devin adapter emit and raw log (#1913), and short or shell-escaped secrets in env dumps (#1907).
- Tasks: worker output schemas no longer leak onto Lead follow-ups and Slack continuations (#1904).
- Codex: `codex_oauth` pool rows stay out of the worker env (#1897), and the legacy `codex_oauth` row counts as pool slot 0 (#1902).
- pi: `GEMINI_API_KEY` is accepted for `google/` models (#1892).
- Claude: workspace trust is seeded for every Claude session (#1899).
- Linear: the session-opening comment goes into the task body (#1898).
- ACP: the USD cost an ACP target reports is recorded (#1896).
- Telemetry: `skill.invoke` is recorded for every harness (#1894).
- Tests: pre-push test git children stay out of the pushing repo (#1908).

## [1.164.0] - 2026-10-06

### Added
- Providers: a native `cursor` harness on `@cursor/sdk` with swarm MCP, steer + queue steering, cancel and per-run token cost (#1882).
- Providers: a native `amp` harness on the Amp CLI (`--stream-json`), with credentials and live test, model validation, cost, swarm MCP and queued steering (#1883).
- Extensions: approval, budget-refusal, email, Kapso and code-host (GitHub, GitLab, Azure DevOps) events bridged as `post.*` events (#1878).
- Dashboard: task detail page overhaul for desktop and mobile (#1881).
- Docs: release notes for the week of 2026-10-05 (#1867).

### Changed
- Approvals: the responder comes from the caller's credential, and the route enforces the gate's `approvers` users, roles and any/all/min policy (#1854).
- Worker image: pi 1.0.2 -> 1.0.3 (#1874); codex 0.160.1, `@cursor/sdk` 1.0.36 and a re-pinned amp CLI (#1888).
- Docs: heartbeat spec synced (#1873), dreaming-v2 skill seed patches (#1871), and bash script `args[0]` binding to `$0` documented (#1870).

### Fixed
- GitHub: an approval with no body and no open review items no longer creates a lead task; set `GITHUB_SKIP_NOOP_APPROVALS=false` to restore it (#1872).
- GitLab: workflow events use the documented past-tense names (#1880).
- Heartbeat: session-log ingestion refreshes a task's session liveness (#1879).
- x402: spending is reserved before payment creation, so concurrent payments cannot exceed the daily limit (#1885).
- Amp: queued steering is delivered at the next tool result and reported delivered only on a consumption receipt; unknown model pins fail fast (#1887).
- Cursor: cache writes are excluded from fresh input tokens (#1886).
- Coverage: the nightly coverage job uses the script endpoint (#1884).

## [1.163.0] - 2026-10-05

### Added
- Dashboard: a longterm key tree and whole-memory view on `/memory` (#1856).
- Dashboard: task status dots and spinners replaced with the reference icon set (#1860).
- Docs: multi-agent orchestration patterns guide (#1864) and a features section with a team collaboration page (#1865).

### Changed
- Memory: `DELETE /api/memory/{id}` (and the script SDK's `memory_delete`) follows the `memory-delete` rule, so only the lead deletes swarm-scoped memories; `POST /api/memory/list` returns an agent caller only its own rows plus swarm-scoped ones (#1855).
- RBAC: only a lead, the operator or a user can create or change stdio MCP servers at agent scope (#1851), change a repo's `allowMerge` (#1852), or attribute a task to a user other than the current task's requester (#1853). The stdio and `allowMerge` checks run inside the write transaction (#1859).
- Docs: workflow example configs and routing corrected (#1862); SSO RBAC note, Sentry summary and compose service table aligned with code (#1863).

### Fixed
- Memory: deleting a keyed document removes its stale chunks (#1857), and a key-only chunk lookup resolves to one visible document (#1861).
- Dashboard: offers a reload instead of crashing when a deploy removes a lazy-loaded chunk (#1866).
- Tests: adapter tests isolate the inherited Claude transport (#1858).

## [1.162.0] - 2026-10-03

### Added
- Comb: an agent-fs review space in the dashboard, off by default behind `COMB_ENABLED`, with `AGENT_FS_PUBLIC_URL` for the browser-facing agent-fs URL (#1728).
- Claude Code mod: a `/swarm` pane, a delegate tool and live task logs inside the agent-swarm plugin (#1838).
- Memory: Azure / Microsoft Foundry embeddings preset and a Memory integration card (#1836).
- Telemetry: `schema_version` 2 identity envelope against the proxy event catalog (#1780).

### Changed
- CI builds and deploys only the newest main commit, and posts deploy outcomes to Slack through the optional `DEPLOY_SLACK_WEBHOOK_URL` (#1842).
- Dependencies bumped: ACP SDK 1.7.0 (#1841), agent-fs pins 0.15.1 (#1840), agent-browser 0.38.2 (#1835).
- Docs: heartbeat spec synced with #1820 (#1834); TLA+ heartbeat and workflow specs synced with main (#1848); README links agent-swarm.dev.

### Fixed
- Shutdown: the API drains on SIGTERM so workers hand off while it still serves, behind `API_DRAIN_MAX_MS` (#1837).
- Runner recovers fenced JSON output for schema-bound tasks (#1833).
- pi reprompts once when the final assistant turn is empty (#1831).
- Workflows honor `node.retry` when an agent-task step's task fails (#1832).
- Linear tracker holders can delegate (#1839).

## [1.161.0] - 2026-10-02

### Added
- Azure DevOps integration: Azure Repos pull-request service hooks create swarm tasks from bot mentions (#1812).
- Claude harness accepts gateway, Microsoft Foundry, Amazon Bedrock and Google Vertex routes (#1816).
- Extensions: opt-in inline install for leads, the operator and dashboard users behind `EXTENSION_ALLOW_INLINE_INSTALL` (#1828), and a deploy-awareness catalog extension (#1826).
- Memory: logical paths under `/longterm` via `key`, `newKey`, `keyPrefix` and path weight (#1814).
- DB retention: count-based retention for `context_versions` via `CONTEXT_VERSIONS_KEEP_LATEST` (#1808).
- pi: `PI_CODEMODE_MODELS` flag lets codemode scripts call pi's `models` API (#1824).
- E2E: the Slack rendering preview comment collapses into one dropdown (#1817).

### Changed
- Harnesses bumped: Claude Code 2.1.287 with claude-agent-sdk 0.3.287, pi 1.0.0, codex 0.160.0 (#1825); ACP SDK 1.6.0 (#1811).
- claude-managed migrated to `@anthropic-ai/sdk` ^0.131.0 (#1805).
- Docs: open-prompt showreel videos playbook (#1809).

### Fixed
- Runner frees a worker slot when the provider session never settles (#1820), and reports pi CLI versions while clearing stale harness versions (#1821).
- Unknown MCP session ids get a 404 so clients reconnect (#1822).
- Azure DevOps payloads missing resource fields are acknowledged instead of returning 500 (#1823).
- Claude sends the task body once in the first message (#1815).
- GitHub pings get a 👀 reaction via `GITHUB_TOKEN` when no GitHub App is installed (#1813).
- dsh: MCP, failure path, sandbox, cost and context, effort, runtime editing (#1810), readable progress and one usage normalization with no phantom cost drift (#1818).
- Memory: a blank `referencesSource` is accepted instead of rejecting the whole summary (#1807); the rater model is pinned and recorded per rating (#1806).

## [1.160.0] - 2026-10-01

### Added
- Slack shows a native working status for the whole life of an ask (#1770).
- Task, schedule and workflow tools reject a model that the assignee's harness cannot run (#1764).
- Webhook workflow triggers support a `standard-webhooks` verification mode (#1760).
- pi: opt-in codemode behind `PI_CODEMODE` (#1731), non-core swarm tools deferred behind `tool_search` with `PI_TOOL_DEFERRAL` (#1729), and installed MCP servers connected through pi's MCP extension (#1730).
- OpenCode emits assistant text so the runner validates the final message against `outputSchema` (#1753).
- Evals: suite v1 freeze and grader validation (#1741), analytics API (#1744), leaderboard with Pareto frontier (#1755, #1771), scenario cards and heatmap (#1759), fan-out, worker-recovery and swarm scenarios (#1745, #1756), publishable benchmark v1.0 page (#1761), and Codex on the ChatGPT subscription with gpt-6.1-sol and gpt-5.6 (#1772).

### Changed
- agent-fs bumped to 0.15.0 (#1748); codex bumped to 0.159.2 (#1735).
- CI: UI e2e artifact uploads time out and retry (#1754); the deploy waits for late Dokploy deployment records (#1742).
- `db.ts` top-level bodies are frozen by a test instead of a line cap (#1783, #1784).
- Docs: dashboard design reference (#1757), `system-one-decision` with provider laya (#1750), model-catalog overlay proposals (#1733), TLA+ specs synced (#1738), and `PI_CODEMODE` / `PI_TOOL_DEFERRAL` in the environment variable reference.

### Fixed
- Claude OAuth key selection is seat-aware for Fable (#1765); a Codex pool login is benched after 2 auth failures in a row (#1763).
- Boot: linear `memory_fts` backfill and retried worker registration (#1791).
- `store-progress` refuses writes to another agent's task (#1737).
- pi codemode runs in the compiled binary, and deleted reloadable config is unset (#1767).
- Telemetry opt-out is honored in dashboard events (#1773).
- Tool-search prompt guidance is gated by harness capability (#1727).
- Memory recall uses task content instead of worker wrappers (#1740).
- OpenCode sends `X-Source-Task-Id` and `X-Context-Key` on the swarm MCP entry (#1749).
- Seeding treats a source-identical live copy as in sync (#1734); `task-failure-audit` projects failure reasons for every groupBy (#1736).
- Dashboard and docs-site UI audit findings (#1743, #1774, #1776); evals image ships the Codex OAuth helpers (#1778).

## [1.159.0] - 2026-09-30

### Added
- Live model catalog: a persistent catalog refreshed from models.dev, hand-verified overlays, and the lead-only `model-catalog-refresh` and `model-catalog-overlay-upsert` MCP tools (#1691).
- Claim-time model-tier resolution: the API server resolves a task's model when a worker claims it, from `MODEL_TIER_<PROVIDER>_<TIER>` config, `latest:<provider>/<target>` aliases guarded by `MODEL_LATEST_SOAK_DAYS` and `MODEL_AUTO_UPGRADE`, and worker overrides, and records `resolvedModel`, `modelSource` and `modelAlias` on the task (#1691).
- `allowCustomModel` on `send-task`, `task-action` and the schedule tools accepts a model id the catalog does not list; without it an unknown id is rejected (#1691).
- Native `system-one-decision` workflow node with key preflight, an OpenRouter provider and confidence-band human review; saving a workflow whose decision key is missing returns warnings (#1715).
- Codex CLI 0.159.0 and GPT-6.1 Sol (#1719).
- Evals: reasoning effort per harness and model (#1710).
- Dashboard dev mode for version gates (#1726).

### Changed
- Worker image bumps claude-code 2.1.285, pi 0.99.1, codex 0.159.1 and opencode 1.18.33 (#1724).
- CI: Merge Gate requires the migration conflict check (#1709); GitHub Actions audit fixes, including the BuildKit cache moving to the GHCR registry (#1717).
- Agent status counts in stats are computed in SQL (#1716).
- Docs clarify external agent-fs links (#1705).
- `MCP.md` now documents tools registered in a subdirectory `index.ts`, so the model-catalog tools are no longer "Documentation not available".

### Fixed
- Registry configures the human MCP remote with user tokens (#1723).
- `onboard` from the Node bin restarts under Bun (#1722).
- Codex worker sessions run with apps disabled (#1720).
- Usage reports read a stored human-free flag and no longer bust their cache on every new task (#1698).
- Task audit seed script hydrates failure reasons (#1718).
- Heartbeat: `HEARTBEAT_CHECKLIST_DISABLE` parses as a flag and `HEARTBEAT_CHECKLIST_INTERVAL_MS=0` turns the recurring check off (#1711); fresh installs are no longer pointed at unseeded scripts (#1714).
- Slack follow-up task prompts render each human message once (#1712).
- Dependents of a superseded task are re-pointed to its resume (#1713).

## [1.158.0] - 2026-09-29

### Added
- Pending approval requests with no explicit timeout are auto-cancelled by the heartbeat after `APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS` days (default 7, `0` disables); a request that gates a running or waiting workflow run cancels that run too (#1663).
- The heartbeat now times out standalone approval requests whose `expiresAt` passed, and notifies the requesting agent with a `hitl.timeout` follow-up task while its source task is still active (#1663).
- Migration 166 adds the `idx_approval_requests_pending_created` index for the auto-cancel sweep (#1663).
- `POST /api/approval-requests/{id}/cancel`, the `cancel-approval-request` MCP tool, the `approval_cancel` scripts SDK method, and a Discard button on the dashboard cancel a pending approval request (#1663).
- `onboard` supports rootless Podman as an alternative container engine, selected with `--container-engine` or `AGENT_SWARM_CONTAINER_ENGINE` (`auto` prefers Docker) (#1658, #1662).
- GitHub sender allowlist extension (#1667).
- Claude Sonnet 5.5 in the model registries (#1679).
- Read-only task Kanban board and agent activity heatmap in the dashboard (#1651).
- Realtime cursors on pages (#1656).
- Kanban, Calendar and ContributionGraph app blocks on Kibo components (#1648); Kibo Spinner, Avatar Stack, middle truncation and a Button status variant in the UI (#1644).
- Evals: moving model aliases pinned at run creation, September 2026 models, and Sonnet 5.5 configs (#1657, #1643, #1677).

### Changed
- An answer or a cancel that arrives after an approval request's `expiresAt` gets 409 and the request becomes `timeout` (#1663).
- The `request-human-input` tool text and the workflow Slack card no longer say that a timeout auto-rejects; the request becomes `timeout` (#1663).
- Worker image bumps `@anthropic-ai/claude-code` 2.1.283 -> 2.1.284 (#1679).
- Compose examples pull MinIO from the pgsty community image (#1654).
- Vulnerable docs-site dependencies bumped (#1635).

### Fixed
- Heartbeat: stall remediation is a compare-and-swap on the observed `lastUpdatedAt` (#1668); the reboot sweep keeps tasks whose session heartbeat is recent (#1669); a task superseded without a resume gets one (#1670); reboot-swept dependents are re-pointed to the retry child (#1664).
- Workflows: a step is claimed once per predecessor completion so racing walkers do not run a node twice (#1675); the join and the run hold while a sibling branch still executes (#1673); heartbeat recovery leaves a retry-pending step to the retry poller (#1678); the retry poller skips cancelled runs (#1666).
- GitHub/GitLab webhooks ack extension-blocked task creation as skipped (#1660).
- A live Slack Socket Mode connection is reported as verified (#1642).
- `PricingProviderSchema` accepts the `dsh` provider (#1652); the UI labels the dsh harness and checks its provider (#1641).
- Linear gets task output as one plain, uncollapsed comment (#1645).
- `chunkContent` hard-split no longer loops forever (#1639).
- Evals: broken checks in script-authoring, delegation-chain, tool-routing and workflow-authoring fixed, delegation-chain grading corrected, and the live catalog kept advisory (#1672, #1681, #1653).

## [1.157.0] - 2026-09-28

### Added
- UI audit closed out: one pager under every list, a Filters popover and labelled "New task" on Tasks, approvals sorted by the soonest live deadline, approver and resolver shown as user chips, compact Usage KPI cards, and a tab strip for the Usage and Settings subnavs on phones (#1627).

### Changed
- Worker image bumps `@anthropic-ai/claude-code` 2.1.280 -> 2.1.283 and `@openai/codex` 0.156.1 -> 0.157.1 (#1630).
- agent-fs 0.13.10 is pinned in the UI e2e workflow and the all-workers Helm example (#1626).

### Fixed
- Spent `defer-task` wake-up schedules are deleted 30 days after they fire instead of piling up forever (#1629).
- On touch devices, Return inserts a newline in the session and chat composers; the send button submits (#1628).

## [1.156.0] - 2026-09-26

### Added
- Subscription plan per credential: Codex reports the plan from its token, Claude plans are estimated from the 7-day rate-limit window, and `PATCH /api/keys/plan` sets a manual plan (`GET /api/keys/plans` lists the catalog). The Usage page compares each subscription with API pricing, and usage summaries are faster through a covering index (migration 164) and a 30 s cache (#1617).
- Mobile dashboard: a stacked "Now" home view, list rows for agents and tasks, and fixes to approvals, budgets, configuration, and task detail below `md` (#1623).

### Changed
- Citation guidance in the base prompt and `store-progress` is scoped to factual claims the reader cannot already see, 1-2 sources (#1622).
- Bundled agent-fs advances to 0.13.10 (#1621).

### Fixed
- A settlement that wakes a `defer-task` waiter no longer also creates a lead follow-up for the same agent (#1620).
- ACP workers verify their target binary at boot instead of checking `claude` (#1619).
- Slack outcome delivery give-up is persisted, so an API restart no longer re-arms an abandoned card; streams are stopped before the final update (#1618).

## [1.155.1] - 2026-09-25

### Added
- First-run onboarding at `/setup` for new installs: connect, swarm identity and theme, AI providers with worker-verified keys and Codex device login, a per-agent model level (Cheap, Optimal, Max), memory embeddings, integrations, and a first task. `GET/PUT /api/onboarding` stores progress in an internal config row and sends onboarding telemetry. Existing installs are marked done on first read and never see it; older APIs keep today's dashboard (#1604).
- Approval-request pages redesigned: answers read as words, keyboard shortcuts for the whole answer and submit flow, and a mobile layout (#1604).

### Changed
- Memory embedding calls request `encoding_format: "float"`, so gateways that answer with floats decode correctly (#1604).

### Fixed
- Slack no longer shows when a deferred task wakes up (#1615).

## [1.155.0] - 2026-09-25

### Added
- Task citations: `store-progress` accepts `citations` (task, memory, GitHub, Slack, agent-fs, page, script-run, URL) referenced as `[citation:N]` in output, rendered as sources in Slack outcome cards; Slack input attachments are no longer echoed in outcomes (#1594).
- Extensions ship scripts and schedules, and install only from the predefined catalog by name (`extension-catalog`, `extension-install` with `template`); manifests may be YAML or JSON and are typed by a generated JSON Schema (#1595).
- Workflow human-in-the-loop nodes can build `questions` at run time from one upstream `{{token}}`, validated before the card is created (#1611).
- Structured PR and issue templates with a PR Body CI check (#1603).

### Changed
- Worker Claude settings deny `ScheduleWakeup` and `Artifact`, blank commit/PR attribution, and disable auto memory (#1608).
- Bundled agent-fs advances to 0.13.9 (#1595).
- README hero video switched to "Every team, one swarm" (#1599).

### Removed
- Inline manifest/files extension installs; they now return `400 inline_install_disabled` (#1595).

### Fixed
- `store-progress` refuses the first inaccurate citation completion, accepts GitHub pull, issue, and commit URLs, and shows only referenced citations inline (#1607).
- Capability-only task affinity matches on capabilities instead of a role, so such tasks are claimable and assignable again (#1601).
- Preserve selected workflow ports during interrupted-run recovery (#1600).
- Show delegated progress and follow-up output in the session view (#1598).

## [1.154.0] - 2026-09-24

### Added
- Typed dashboard configuration controls for durations, JSON objects, and multiple choices, with explicit overrides for environment-provided values (#1587).
- A Hive field Open Graph card for dashboard link previews (#1591).
- Agent-fs display-name seeding for provisioned agents (#1589).

### Changed
- Unset `MEMORY_RATERS` enables citation ratings and explicit self-rating hints on new and existing deployments; an explicitly empty value disables all raters (#1588).
- Bundled agent-fs advances to 0.13.7 (#1589).

### Fixed
- Apply memory preset defaults at runtime, including hybrid search, graph expansion, and a demotion floor of 1.0 (#1585).
- Preserve steering sender names and kinds in agent messages and dashboard chips, including buffered Slack messages (#1590, #1592).
- Show Slack task deferrals as waiting with a wake-up time, update the same card when the continuation finishes, and keep status icons beside outcome text (#1569, #1586).
- Keep heartbeat recovery from reclaiming workflow runs with live graph walks (#1584).
- Hide extension identities from normal agent listings and reject task and schedule assignments to them (#1583).

## [1.153.0] - 2026-09-23

### Added
- **Agents can install and own inert extension drafts**, with owner-scoped worker updates and deletion, creator metadata, and validation that does not import the bundle. Activation remains restricted to leads, operators, and dashboard users (#1567).
- **Claude Opus 5.5 is available in the model catalog and pickers**, with managed-provider support, pricing, reasoning settings, and context-window metadata (#1575).

### Changed
- **Slack transport selection is explicit** through `SLACK_MODE`. Socket Mode remains the available ingress; selecting HTTP validates its credential contract but leaves Slack unavailable until the HTTP receiver ships (#1543).
- **The Opus alias used for pricing and model display, and the UI Claude fallback, now resolve to Opus 5.5** (#1575).
- **Docker build workflows use build-push-action 7.4.0 and setup-buildx-action 4.4.1** (#1573, #1574).

## [1.152.2] - 2026-09-22

### Added
- **AI Builders presentation on swarm memory**, with a self-contained slide deck and static deployment instructions (#1563).

### Fixed
- **Slack identifies the bot's own mention in assistant DMs and buffered follow-ups**, including thread context, instead of labeling it as an unknown user (#1562).
- **Task logs display inline tool-result images**, loading previews near the viewport and opening them at full size on click (#1564).
- **AI Builders deck pins static deployment settings** for subsequent Vercel builds (#1565).

## [1.152.1] - 2026-09-21

### Fixed
- **AgentMail archives verified inbound deliveries before acknowledgement**, retaining minimized content for 30 days independently of task-routing filters. Contact triage can discover unauthenticated inbound mail without relying on provider listing indexes; external enrichment requires provider-specific operator approval (#1549).

## [1.152.0] - 2026-09-18

### Added
- **Trusted leads can manage the full extension lifecycle** through MCP and the script SDK: enable, disable, activate a stored version, and delete disabled extensions (#1544).

### Changed
- **Worker images include agent-browser 0.38.1** (#1538).
- **Migration conflict checks run in the merge queue**, with stale-PR notifications when main changes (#1542).

### Fixed
- **Operators can restrict lead extension activation** with the deployment-only `EXTENSION_ALLOW_LEAD_ACTIVATION` switch; agent lifecycle requests record caller and target version before side effects (#1546).
- **Task output salvages leaked tool parameters before persistence**, recovering valid attachments while stripping malformed tails (#1545).
- **Slack omits misleading defer ETAs** from task output (#1539).

## [1.151.0] - 2026-09-17

### Added
- **Swarm extensions install trusted TypeScript hook bundles** with versioned configuration, REST and MCP tools, dashboard activation, and lifecycle diagnostics (#1441).

### Changed
- **Fresh deployments enable production feature defaults** for Slack renderer v2, lead thread steering, task steering, multi-runtime workers, RBAC, and task-tool preloading. Explicit overrides remain supported (#1536).

### Fixed
- **Deferred waits wake on cancellation and follow superseded tasks**, preserving continuity when watched work is replaced (#1526).
- **Slack delivers deferred continuation outcomes without delegation rendering**, omits empty tree blocks, and uses fallback delivery with bounded retries for failed outcome messages (#1531, #1530, #1535).
- **Memory embeddings respond to configuration reloads without an API restart**, including background backfill when credentials become available (#1533).
- **Slack Connect notification dismissals persist across dashboard loads** (#1527).
- **Scripts reject non-JSON API responses instead of reporting false success** (#1523).
- **Compose examples pin swarm images, persist API data without shadowing application files, and route agent-fs previews through HTTPS** (#1525, #1529, #1534).

## [1.150.0] - 2026-09-16

### Added
- **Deferred work can wait for all or any of several task outcomes**, with one deadline and continuity across further deferrals (#1510).
- **Task routing records whether a reason came from the caller or the engine**. Explicit MCP worker assignments require a routing note explaining the choice (#1507).
- **Slack task Work Objects can show current details in a flexpane**, behind the opt-in `SLACK_WORK_OBJECTS_ENABLED` flag and channel/user access checks (#1493).
- **The dashboard adds a notifications bell and Slack Connect invitation request**, with per-user dismissal and completion state (#1508).
- **Session messages send with Enter and accept pasted file attachments**, while Shift+Enter inserts a newline (#1500).
- **Serply search is available through the integrations dashboard and a bundled skill**, covering web, news, and scholar results (#1515).

### Changed
- **Worker images and deployment examples use agent-fs 0.13.6** for reliable search (#1516).
- **Task output follows concise writing guidance**, retaining exceptions for requested detail and structured output (#1489).

### Fixed
- **Compose includes all agent roles and persists generated identities**; MinIO images pull from Quay (#1490, #1499).
- **Every automation template is available on installation**, including templates omitted from the default seeder subset (#1501).
- **Credential reports retry so parked workers can recover**, and Claude version probes have a bounded startup timeout (#1504, #1496).
- **Slack buffered follow-ups retain file attachments**, and rendered attachment links preserve paths and labels (#1492, #1506).
- **Deferrals display a readable wake-up time and schedule link**, preserving that outcome in Slack task trees (#1494, #1509).
- **Dashboard attachments open in their file viewer without double-encoding paths**, and users are prompted for missing organization names (#1503, #1514, #1488).
- **Development helpers require explicit credentials instead of weak defaults** (#1512).
- **Moving Docker image tags publish in deployment order**, preventing an older build from replacing newer tags (#1513).
- **The Slack manifest matches the production app configuration**, and plugin packaging gains security/privacy documentation with a reproducible scanner workflow (#1498, #1495).

## [1.149.1] - 2026-09-15

### Added
- **Seeded automations that need no configuration enable automatically**, including a swarm update check schedule (#1486).

### Fixed
- **Helm installs every Full Swarm profile by default** (#1487).

## [1.149.0] - 2026-09-15

### Added
- **Task assignments record routing reasons and decision-time snapshots**, including worker load and continuity candidates. Explicit MCP agent assignments and REST assignments/offers now require `routingReason` (#1482).
- **Deferred tasks can wake when a watched task completes or fails**, with a required deadline and durable deduplication across restarts (#1474).
- **Blocked-waiting progress updates nudge agents toward deferral** after three minutes since the previous update, without changing task state (#1472).
- **A bundled comms skill supports clarity rewrites**, with concise default response guidance (#1470).

### Changed
- **Lead delegation defaults to automatic follow-ups**, reserving inline polling for essential results expected within about a minute (#1476).

### Fixed
- **Schema-validated tasks can defer with structured output**, preserving the JSON result while logging deferral details separately (#1469).
- **Automation setup refusals send deduplicated Slack alerts** with missing requirements and a setup link when an alerts channel is configured (#1475).
- **Legacy schedules no longer block on unused setup requirements** after a targeted migration repairs their metadata (#1478).
- **ACP session credentials enforce configuration permissions**, and failed token revocation is logged with bounded cleanup requests (#1481).
- **The docs site requires Next.js ^16.3.3** to address GHSA-p293-qw3h-jr36 (#1479).

## [1.148.0] - 2026-09-14

### Added
- **Helm supports cert-manager HTTPS shortcuts and local agent-fs storage**, with an all-worker example; Compose offers automatic HTTPS through Caddy (#1468).
- **Harness plugin descriptors share release versions** through `prepare-release` (#1468).

### Fixed
- **ALB ingress defaults to the API health endpoint**, and worker pool probes tolerate startup load (#1468).
- **Valid MCP inputs are accepted consistently across harnesses** (#1465).
- **Session transcripts show turn-prompt text and distinguish skill invocations** (#1460).

## [1.147.0] - 2026-09-14

### Added
- **Pi workers support Bedrock bearer authentication**, requiring a Bedrock API key and explicit region, with live credential probing and model enumeration (#1430).
- **Pages serve cached SVG images directly**, including a seeded refresh script for live repository star history (#1448).
- **Task turn prompts use seeded skills**, and resumed tasks retain attachment fetch instructions and required output schemas (#1442).

### Changed
- **Task transitions live in a dedicated database repository**, preserving task lifecycle behavior (#1456).
- **Database repositories isolate runtime lifecycle, agents, context versions, and task reads**, preserving the public database facade (#1450, #1454, #1455).

### Fixed
- **New heartbeat tracked items require an expiry**, preventing unbounded tracking entries (#1458).
- **ACP target processes receive an ephemeral session credential**, scoped to the agent and task and revoked when the session ends (#1417).
- **Codex unknown log items show their original type and a readable summary** (#1459).
- **Slack files reach workers as task attachments**, both when shared with the bot and when fetched by task-scoped Slack tools (#1438).
- **Concurrent Claude sessions cannot overwrite newer profile content with stale files**, using lineage-aware compare-and-set synchronization (#1433).
- **Deferred tasks create uniquely named wake-up schedules** to avoid collisions (#1451).
- **E2E visual staging preserves nested frame directories** (#1446).

## [1.146.0] - 2026-09-12

### Added
- **The session composer accepts drag-and-drop attachments**, with file-type and 50 MB size checks before upload (#1432).
- **The E2E runner discovers scenarios automatically**, enforces unique names and execution order, and supports group selection. Slack visual reports can publish on fork PRs through validated artifacts (#1439).

### Changed
- **Document delivery defaults to Markdown in agent-fs**, or Markdown task attachments when agent-fs is unavailable. Pages are reserved for polished shared artifacts or explicit requests (#1437).

### Fixed
- **Credentialed CORS uses a hosted/dev allowlist by default**. Custom dashboards must configure `CORS_ALLOWED_ORIGINS`; the deployment-only compatibility flag does not grant cookie credentials to unlisted origins (#1436).
- **ACP prompt usage persists for token accounting**, including reported token counters (#1431).
- **Persisted ACP tool updates render without transcript noise** in session logs (#1429).

## [1.145.0] - 2026-09-11

### Added
- **Task callers can require structured JSON results with `send-task.outputSchema`** on both owner and user MCP surfaces (#1419). Invalid nested schemas are rejected at submission, and completion validates the result.
- **The Configuration page exposes the follow-up context preamble budget**, with a validated 100–20,000 token range and a restart requirement (#1423).

### Changed
- **25 core tools are available without discovery**, adding frequently used script, query, KV, configuration, repository, memory-editing, and steering operations (#1422).

### Fixed
- **Memory edits enforce ownership or lead authorization**, including edits by ID to swarm-visible memories (#1425).
- **Fallback database queries use a read-only connection**, blocking writes even when a statement returns rows (#1424).

## [1.144.0] - 2026-09-10

### Added
- **Realtime rooms share state between pages, agents, scripts, and workflows** (#1406), with browser presence, transient channels, MCP room operations, and a dashboard snapshot inspector.
- **Claude workers can opt into the Agent SDK transport** (#1404). The dashboard exposes transport selection and identifies SDK sessions on task details and agent lists (#1411).
- **Delegated Slack task results reach the originating thread** (#1372), including late child results and failure outcomes when delegation rendering is enabled.

### Fixed
- **Published pages default to a light canvas** (#1409), and the browser SDK no longer requests the removed configuration endpoint (#1412).
- **Sandbox resource limits always run through Bash** (#1405), avoiding shell-dependent launch failures.
- **WebSocket dependencies no longer resolve the vulnerable ws version** (#1410, #1415).
- **Rebuilt visual reports preserve Vercel deployment guards** (#1407).

## [1.143.0] - 2026-09-09

### Added
- **Codex tasks run through an isolated app-server with native steering and interruption** (#1393), with queued input accepted on the next turn and process-group termination as a cancellation fallback.
- **Slack reactions are configurable per event** (#1384), covering acceptance, buffering, immediate flush, steering, completion, and failure, with shortcode validation and default fallback.
- **A public operator skill guides Compose and Helm installations** (#1388), with setup checklists and a shorter README.

### Changed
- **Gateway setup supports any OpenAI-compatible endpoint for pi and opencode** (#1383), with dashboard configuration and updated provider guidance.
- **Templates UI upgrades Next.js to 16.3.3** (#1398).

### Fixed
- **Slack terminal replies survive API restarts** (#1378), with durable pending delivery and persisted progress-message tracking for retries.
- **Codex app-server logs render in the dashboard and eval viewer** (#1399), and task context usage follows the shared display calculation. Codex advisories are distinguished from failures and Astra models are labeled correctly (#1387).
- **Worker identity refreshes safely before each task prompt** (#1391), preserving local edits while applying current profile defaults.
- **Sandboxed scripts have independent process-tree containment** (#1392), including descendants that start a new session.
- **ACP protocol traffic is persisted for diagnostics and configuration metadata is scrubbed before emission** (#1385, #1389).
- **Published pages preserve authored styles when Tailwind loads** (#1382).
- **The feedback popup waits for the configured install age**, and dashboard status tolerates older APIs without automation fields (#1390, #1381).
- **Script pause, query saturation, and migration queue checks are more stable** (#1396).

## [1.142.0] - 2026-09-08

### Added
- **Fresh self-hosted installs bootstrap bundled automations safely** (#1330), with shared preflight checks for required parameters and integrations, `needs_setup` status in the dashboard, and fail-forward dispatch until setup is complete.
- **The dashboard configures Agent Client Protocol target presets** (#1368), including discovered presets, custom commands and arguments, environment overrides, and editable per-agent runtime settings.
- **A Playwright dashboard E2E suite publishes durable evidence and tracker results** (#1364, #1373), with seeded isolated stacks, nightly coverage, agent-fs artifacts, PR summaries, and ingest validation.

### Changed
- **Durable script workflows broker swarm capabilities outside the user-code realm** (#1304), keeping authenticated host operations behind a bounded capability bridge while workflow code runs in a credential-free guest.

### Fixed
- **Provider and script subprocess trees terminate as process groups** (#1371), preventing grandchildren from surviving cancellation, timeout, or worker shutdown.
- **Codex reports the resolved OAuth pool slot as its primary credential** (#1370), so runtime readiness and dashboard status reflect the credential actually selected for the session.

## [1.141.0] - 2026-09-07

### Added
- **Operators can select Agent Client Protocol runtimes from the dashboard** (#1363), including runtime-aware agent settings, provider icons, capability checks, and API support for the `acp` harness.

### Fixed
- **Directly assigned tasks are not rejected by inherited routing affinity** (#1362), so explicit ownership takes precedence over provenance inherited from a parent task.
- **Routing-affinity enforcement is audited across task dispatch and recovery paths** (#1365), closing gaps in follow-up routing and documenting the end-to-end invariants.

## [1.140.0] - 2026-09-06

### Added
- **Self-hosted installs show a one-time admin feedback popup** (#1331) that posts straight from the browser to a configurable feedback endpoint, with no swarm-side route or storage.

### Changed
- **Worker browser automation moves from `qa-use` to `agent-browser`** (#1352). The full worker image installs `agent-browser` 0.36.0 next to a direct `playwright` 1.58.0 pin and points it at the existing Playwright Chromium, so the image still ships one browser. The `qa-use` CLI and its baked skill are gone. A new seeded `agent-browser` skill covers the snapshot, act, screenshot loop, the agent-fs upload recipe, and the manual fallback on the slim image, and the seeded `qa` skill now defaults to it (pristine seeded copies update at the next boot; operator-edited copies are preserved as usual).
- **Worker harness pins move to the current weekly releases** (#1359) for Claude Code, pi, Codex, and OpenCode, with matching package dependencies.

### Fixed
- **Agent start-up scripts stay readable after a container restart** (#1360), so workers that ship a setup script no longer crash-loop on `Permission denied` until they are recreated.

## [1.139.0] - 2026-09-05

### Added
- **Pull requests can publish Slack workflow screenshots as visual E2E evidence** (#1338), with legacy and v2 rendering scenarios, artifact capture, and an automated PR comment.
- **Hosted dashboard builds can select their Plausible site independently** (#1334) through `VITE_PLAUSIBLE_SCRIPT_ID`, so demo and production deployments do not mix analytics.
- **The authenticated stats endpoint reports effective multi-runtime state** (#1327), allowing clients to distinguish a disabled feature from an enabled deployment with no registered runtimes.

### Changed
- **Bundled agent-fs deployments move to v0.13.5** (#1347) across worker, Docker Compose, Helm, and co-deployment documentation pins.
- **Product integration documentation uses one consolidated section** (#1325), with canonical guides and corrected cross-links across setup, playbooks, and references.
- **Provider documentation makes capability gaps explicit** (#1353), with a dedicated comparison matrix and clearer personalization guidance.
- **Worker harness pins track current compatible releases** (#1358) — Codex plus its SDK move to 0.153.4, adding GPT-6 Astra to the explicit-model catalog with current pricing, context-window, and reasoning metadata.

### Fixed
- **Reboot recovery preserves tasks claimed after server boot** (#1351), registers active sessions before slow provider startup, and bounds opencode session creation.
- **The script sandbox handles loaded-host process limits predictably** (#1326), with additional process headroom and retryable `capacity_exceeded` classification.
- **Pool-starvation escalation enforces Lead authorization explicitly** (#1344) instead of inheriting ordinary routing affinity.
- **Worker bootstrap rewrites remove stale files first** (#1350), preventing failed overwrites during container startup.
- **Skill search tokenizes multi-word queries** (#1328), improving matches without changing the skill catalog.
- **Nightly E2E reporting preserves Codex OAuth data and collects logs portably** (#1348).
- **Agent-fs provisioning retries after boot registration** (#1355), recovering when the initial worker setup races agent registration.
- **Sandbox-spawning SIGABRT tests use an explicit timeout** (#1354), preserving coverage under parallel CI load.

## [1.138.0] - 2026-09-03

### Added
- **A generic Agent Client Protocol harness can run any ACP-speaking coding agent** (#1320), including provider selection, session execution, and setup documentation.
- **Microsoft Graph joins the built-in connection catalog** (#1318), with credential binding and typed access from swarm scripts.
- **A black-box E2E runner validates REST and MCP contracts against live swarm stacks** (#1311), with deterministic coverage reporting and reusable scenario infrastructure.
- **The dashboard supports a fixed public demo mode** (#1319) and reports actionable setup failures during a user's first task (#1312).
- **Onboarding treats harness-provider selection as a first-class setup step** (#1315).
- **Integration connection telemetry records successful setup events** (#1324).

### Fixed
- **UI follow-up tasks route to the Lead** (#1316), preserving authorization and intended ownership.
- **Codex OAuth respects `HOME` overrides** (#1313) when locating the local credential store.
- **Slack can target a mock API endpoint for deterministic integration tests** (#1310).
- **Pre-push sandbox checks probe process capacity before running affected tests** (#1314, #1317), reducing loaded-host false failures.
- **Memory search consumption counts each returned document once** (#1264).
- **Next build output is excluded from repository lint scans** (#1321).

## [1.137.0] - 2026-09-03

### Added
- **Onboarding can configure Docker Compose image pull policy** (#1302) — `onboard --pull-policy` accepts `always`, `missing`, or `never` and writes the choice into generated Compose services.
- **Claude Fable 5.1 and Mythos 5.1 are available across direct and managed Claude runtimes** (#1303), including model-picker labels, shortname resolution, context windows, and pricing fallbacks.

### Changed
- **Bundled agent-fs deployments move to v0.13.3** (#1306), with a new `bump:agent-fs` command that validates and updates the worker, Compose, Helm, and documentation pins together.
- **Worker harness pins track current compatible releases** (#1296) — Claude Code moves to 2.1.258, Codex plus its SDK to 0.152.1, and OpenCode plus its SDK to 1.18.26.

### Fixed
- **Workflow retries restore checkpointed inputs and preserve the branch originally taken** (#1297, #1298), preventing empty interpolations and execution of inactive branches after a retry.
- **Cancelling a workflow closes its pending approval gates** (#1300), rejects stale responses, and notifies linked Slack approval threads.
- **Lead-only task authorization is enforced across assignment, offers, claims, and recovery** (#1276), while ordinary tasks may still target Lead agents.
- **Database retention drains oldest rows predictably and exposes bounded catch-up telemetry** (#1299), so large backlogs converge without starving later tables.
- **Star-history refreshes install their own renderer dependency** (#1301), removing reliance on runner-global tooling.

## [1.136.0] - 2026-09-01

### Added
- **Operators can opt into retention windows for non-critical database logs** (#1252) — independent session, agent, and event policies support dry-run counts, bounded deletion, metrics, and an operational rollout guide while remaining disabled by default.

### Changed
- **Worker harness pins track current compatible releases** (#1277) — Claude Code moves to 2.1.251, Pi to 0.84.4, Codex to 0.151.0, and OpenCode plus its SDK to 1.18.25.

### Fixed
- **Inbound API telemetry resolves to endpoint-level resources in APM backends** (#1293) — HTTP request spans now use OpenTelemetry's `SERVER` kind, preserve low-cardinality route templates, and record premature response closes without inflating error rates.
- **Sibling task prompts distinguish creation time from recent activity** (#1281) — progress updates no longer make an older sibling look newly submitted and trigger duplicate-work assumptions.
- **Tasks with attachments become dispatchable only after their upload batch settles** (#1273) — draft tasks remain visible and cancelable, promote idempotently after uploads, and self-promote after abandoned uploads time out.
- **The documentation root uses a permanent redirect** (#1284), avoiding repeated temporary redirects for clients and crawlers.

## [1.135.2] - 2026-08-29

### Changed
- **Worker harness pins track current compatible releases** (#1261) — Claude Code moves to 2.1.246, Pi to 0.84.3, Codex to 0.149.1, and OpenCode plus its SDK to 1.18.23.

### Fixed
- **Bundled agent-fs image pins stay synchronized at v0.13.2** (#1267) — Helm and Docker Compose defaults now point at the current image, unblocking the version-sync release gate.
- **Agent-fs provisioning recovers when an agent registration already exists** (#1265) — a conflicted registration now creates a recovery identity and stores fresh credentials instead of leaving the agent without access.
- **Compiled deployments reliably discover and apply the baseline schema** (#1263) — migration startup detects Bun's virtual filesystem explicitly, falls back to the configured migration directory, and fails loudly instead of booting an empty database.
- **Database query responses expose row-limit metadata consistently** (#1260) — REST and MCP callers can distinguish complete results from capped results using `truncated` and `rowLimit`.
- **API reference categories stay consolidated without breaking old links** (#1256) — task-template and workflow-event endpoints live under their canonical categories, with permanent redirects from the former pages.

## [1.135.1] - 2026-08-24

### Changed
- **Requester attribution uses a single grouped database query** (#1251) — per-person usage reporting avoids repeated lookups while preserving the existing result shape.

### Fixed
- **Agent-fs attachment pointers are verified before task state changes** (#1247) — `store-progress` rejects missing or inaccessible files atomically and persists the exact verified organization and drive scope.
- **Script credential egress stays enforced across runtime entry points** (#1249) — imported and MCP-executed scripts cannot bypass bound-secret handling.
- **Development Slack processes require an explicit Socket Mode opt-in** (#1245) — local API runs no longer consume production events merely because Slack tokens are present.

## [1.135.0] - 2026-08-22

### Added
- **System prompt v2 gives every harness a shorter operating contract with pointer skills** (#1217) — agents receive the same core workflow, memory, scheduling, Slack, and code-quality guidance with substantially less prompt overhead, while the new `memory-store` MCP tool and script SDK operation provide an explicit memory write path.
- **Database writes retry transient SQLite contention at the shared client boundary** (#1229) — `SQLITE_BUSY` handling is centralized so concurrent API work can recover without each caller implementing its own retry loop.

### Changed
- **Runtime database access now uses an asynchronous client seam** (#1204) — API-owned storage paths share transaction-aware async query primitives while preserving existing behavior.
- **The worker and CI toolchain moves to Bun 1.4** (#1216, #1234, #1239) — parallel test execution, hard child-process timeouts, dependency deduplication, and consistency gates keep local and CI behavior aligned.
- **Deployment workflows use least-privilege GitHub token permissions** (#1238), and bundled deployments track agent-fs 0.13.1 (#1232).

### Fixed
- **agent-fs operations fail within bounded deadlines and UI uploads run concurrently** (#1226, #1241) — stalled providers return a 504 instead of hanging requests, while multi-file attachments no longer upload serially.
- **HTTP route failures reach the central request error handler** (#1233) instead of escaping before a structured response can be produced.
- **Tool-loop detection serializes updates per session** (#1230), preventing fire-and-forget callers from losing loop state under concurrent writes.

## [1.134.0] - 2026-08-21

### Added
- **Lead agents can manage Slack channel lifecycles** (#1213) — new MCP tools create public or private channels, invite up to 100 workspace users, and archive channels with lead-only RBAC, idempotent membership handling, and clear scope-remediation errors.
- **Operators have dedicated setup guides for model gateways and multi-runtime agents** (#1206, #1211) — the docs now cover OpenRouter-compatible gateway routing and the deployment, capacity, identity, and liveness model for multiple runtimes serving one logical agent.

### Changed
- **Database migration failures stop API startup** (#1215) — boot now fails before accepting traffic when a migration cannot complete instead of continuing against a partially upgraded schema.

### Fixed
- **Prompt-template reconciliation preserves intentional state** (#1209, #1212) — code-default drift is surfaced without overwriting stored defaults, while disabled templates and custom overrides keep their state across worker session reconciliation.
- **Rotated configuration secrets are scrubbed immediately** (#1210) — the runtime refreshes the redaction cache as soon as a secret changes, preventing the previous value from leaking during the cache interval.
- **Heartbeat recovery releases offers stranded on offline agents** (#1207) — offered tasks return to the claimable pool when their intended offeree is no longer online.

## [1.133.1] - 2026-08-20

### Added
- **Agent prompts adapt to requester communication preferences** (#1197) — canonical requester profiles can supply language, tone, and verbosity guidance without changing the task payload.
- **Agent details expose active runtime instances** (#1199) — operators can inspect per-process liveness and capacity behind a logical multi-runtime agent.

### Changed
- **Usage-attribution lookup is indexed** (#1201) — requester attribution retrieval avoids repeated full scans as task and session history grows.
- **The Helm deployment tracks agent-fs 0.13.0** — the default backend image pin advances with the current shared-filesystem release.

### Fixed
- **Requester provenance survives usage attribution** (#1198) — human-initiated work remains tied to the canonical requester through reporting paths.
- **Script SDK schedule listings preserve full task templates** (#1202) — catalog scripts no longer receive truncated schedule templates when listing scheduled work.
- **Database query execution has a hard subprocess timeout** (#1192) — runaway diagnostic queries are terminated outside the API process instead of monopolizing it.

## [1.133.0] - 2026-08-20

### Added
- **Multiple worker runtimes can serve one logical agent** (#1184) — opt-in runtime identities track per-process liveness, capacity, and credential readiness while preserving a shared agent-level task limit and the existing single-runtime default.
- **Task attachments are authoritative evidence for shipped pull requests** (#1193) — completion and VCS discovery persist canonical GitHub PR attachments, historical valid PR output is backfilled additively, and aggregate reporting retains output matching only as a compatibility fallback.

### Fixed
- **Usage attribution reports the human-attributable population and per-person outcomes** (#1194) — autonomous work no longer dilutes coverage, while initiated and shipped problems plus agent, repository, and surface reach remain separate, non-ranked measures.
- **Workflow runs preserve their triggering human through retries and recovery** (#1191) — MCP, authenticated HTTP, schedules, and resolved Kapso triggers carry canonical requester identity without assigning ownerless triggers to the workflow author.

## [1.132.0] - 2026-08-19

### Added
- **Identity files now have ratcheting prompt-size budgets** (#1174) — SOUL.md and IDENTITY.md converge toward 10,000 characters, CLAUDE.md and TOOLS.md toward 20,000, and existing oversized profiles can stay level or shrink without accepting further growth.

### Changed
- **Worker harness pins track current compatible releases** (#1173, #1185) — Claude Code moves to 2.1.235, Pi to 0.84.2, Codex to 0.148.0, and OpenCode plus its SDK to 1.18.18.
- **Session log queries use a creation-time index** (#1182) — deployments add an index on `session_logs.createdAt` for faster chronological lookups.

### Fixed
- **Task creation validates input at the shared service boundary** (#1186) — REST, MCP, scripts, webhooks, schedulers, and internal callers reject malformed task payloads before persistence while preserving explicit priority zero.
- **Rejected identity-file syncs are visible and isolated by field** (#1181) — valid profile edits still persist when another field exceeds its budget, rejection and reconciliation events preserve the evidence, pre-boot backups protect divergent local content, and the next session receives recovery guidance.
- **The API alerts operators when claimable tasks stop being picked up** (#1177) — a database-backed alarm reports a queue stalled for 30 minutes and posts recovery once pickups resume.
- **Task claims synchronize agent activity state immediately** (#1178) — polling transitions the claiming worker to active status alongside the task start.
- **Fire-and-forget integrations contain rejected promises consistently** (#1176) — runner, heartbeat, tracker, workflow, onboarding, memory, and shutdown paths log scrubbed failures without leaking unhandled rejections.
- **Native and workflow scripts resolve module URLs as filesystem paths** (#1170) — file-URL entry points no longer break schema extraction, type checking, or subprocess execution.
- **Legacy MCP discovery probes receive a deterministic method-not-found response** (#1172) — unsupported `server/discover` calls no longer allocate or strand an MCP transport session.

## [1.131.1] - 2026-08-13

### Added
- **Swarm Apps now have a practical build guide** (#1162) — new recipes and screenshots explain when to use apps and how to build common app patterns.

### Changed
- **Model registries track current Anthropic pricing** (#1160) — Sonnet 5 uses its introductory pricing now and transitions to standard pricing on schedule.

### Fixed
- **Daily reflection audits inspect the complete skill catalog** (#1163) — audit guidance now paginates skill records and includes stable skill identifiers so findings are not silently omitted.

## [1.131.0] - 2026-08-11

### Added
- **User-token dashboards bind identity to the authenticated principal** (#1147) — a new `/api/whoami` route resolves `aswt_` tokens, embedded connections stay tab-local and activate automatically, and token-bound sessions expose a static identity instead of allowing user switching.
- **Apps and scripts participate in canonical asset namespaces** (#1150) — migrations, listing/filtering, and permission-aware move endpoints add `app` and `script` asset keys while preserving owner and global-scope RBAC rules.
- **Bundled scheduled-task resilience guidance standardizes bounded polling** (#1149) — recurring agents poll once per turn, treat unregistered checks as pending, aggregate all CI states, and stop promptly on failures.

### Changed
- **Worker harness pins track current compatible releases** (#1152, #1155) — Claude Code moves to 2.1.226, Codex to 0.147.0, OpenCode to 1.18.15, and the Pi harness family to 0.84.1.

### Fixed
- **Workflow script nodes reject unresolved workflow-input tokens before execution** (#1153, #1154) — validation is scoped to built-in and declared input roots so dynamic values must travel through `config.args` while unrelated literal mustache data remains intact.
- **MCP OAuth honors each client's registered token-endpoint authentication method** (#1157) — code exchange, refresh, and revocation support Basic, body-post, and public clients consistently, preserve legacy clients, and redact transmitted credential forms from errors.
- **Approval requests explain and block invalid required responses** (#1158) — text, select, boolean, and approval answers are validated before submission and missing questions are surfaced to the user.

## [1.130.0] - 2026-08-08

### Added
- **Swarm Apps can synchronize source-backed models through scripts and connections** (#1140) — app definitions declare source mappings, on-demand or scheduled syncs reconcile projected rows, and credential resolution follows the source script's owner without exposing secrets to the sync engine.
- **The OpenAPI surface now carries typed response schemas for every route** (#1141) — generated TypeScript definitions provide end-to-end request and response types, backed by a hard coverage gate that prevents untyped endpoints from landing.

### Fixed
- **MCP OAuth reuses each connector's dynamically registered client** (#1124) — persisted DCR credentials survive subsequent authorization flows instead of registering a new client on every attempt.
- **Script runtime fetches honor signals that were already aborted** (#1146) — pre-aborted requests now reject immediately instead of starting network work.

## [1.129.0] - 2026-08-07

### Added
- **Swarm Apps provide versioned, RBAC-aware app lifecycles** (#1066) — reusable UI elements, schema migrations and rollback/history, named queries/actions, and per-user configuration are available through the API, MCP, scripts, and dashboard.
- **Workflow `foreach` nodes fan out agent-task children and rejoin deterministically** (#1093) — bounded iterations, retries, failure policies, and nested run visualization support parallel workflow work.
- **Swarm scripts receive generated per-app TypeScript APIs** (#1130) — registered apps contribute typed clients and declarations during script authoring and type checking.
- **Usage reporting includes per-user cost attribution** (#1115) — the Usage page and backing APIs break spend down by requester.
- **Agent Swarm publishes a host-agnostic MCP Registry entry** (#1135) — release-triggered metadata covers npm and self-hosted streamable-HTTP deployments.
- **The dashboard supports parametric themes and a unified motion and chrome layer** (#1123).

### Changed
- **Bundled skills now seed from canonical database-backed templates** (#1083, #1106), with vendored ai-toolbox content and single-source generated `SKILL.md` artifacts.
- **Worker dependencies refresh agent-fs to 0.12.2 and context-mode to 1.0.169** (#1108, #1109), while the Helm deployment tracks the current agent-fs backend image (#1127).

### Fixed
- **Script and webhook execution is hardened against injection, SSRF, and fail-open authentication** (#1107, #1112, #1138), including sandboxed subprocesses and inert Bun argument handling.
- **Page sessions, proxy paths, and ownership checks enforce stronger security boundaries** (#1113).
- **Session cost computation is TTL-aware and per-model, with harness dual-write and correct multi-turn/provider accounting** (#1134, #1136).
- **Requester attribution, session-summary sourcing, and profile edits survive sync and restart paths correctly** (#1116, #1131, #1132, #1137).
- **GitHub review replies require the configured bot identity** (#1133), and Codex credential/bootstrap reload paths preserve valid standalone and pooled credentials (#1114).
- **Agent-fs attachments preserve scoped IDs and safe, correctly encoded filenames** (#1118, #1126).
- **Slack accepted-message, persona, and steering reactions render consistently** (#1103, #1111, #1121), while incomplete approval responses are rejected (#1119).
- **Dashboard task and integration state stays accurate** — superseded tasks are terminal (#1128), and blessed connections save without clobbering OpenAPI base URLs (#1110).
- **Internal structured summaries reject malformed model output without blocking pre-push validation** (#1125).

## [1.128.0] - 2026-08-05

### Added
- **Workflow script nodes support validated wall-clock budgets up to five minutes** (#1089) — inline and catalog-backed scripts share their configured timeout with the workflow watchdog, authoring APIs reject out-of-range values, and longer orchestration is directed to durable journaled script runs.

### Fixed
- **Live task transcripts render current Claude, Codex, and OpenCode events consistently** (#1092) — provider-specific tool, progress, error, file, and collaboration events remain readable while sessions run, with a lifecycle waterfall for recognized Claude and OpenCode sub-agents.
- **Slack reactions now acknowledge only messages the swarm has accepted** (#1094) — task creation, queuing, and steering add a best-effort :eyes: reaction after acceptance, while duplicate reactions are harmless and failed ingestion is not falsely acknowledged.

## [1.127.1] - 2026-08-04

### Changed
- **Image releases are reported to both production and development intake endpoints** (#1085) — production delivery remains authoritative while the best-effort development leg keeps golden-image metadata fresh without masking production failures.

### Fixed
- **HTTP task completion now matches MCP's first-call-wins result guard** (#1084) — conflicting late result text is rejected while identical retries remain idempotent.

## [1.127.0] - 2026-08-03

### Added
- **Tasks can be filtered by requester in the dashboard and API** (#1080) — the URL-backed single-select facet supports a specific user, the current dashboard identity, or unattributed tasks while keeping list and count queries aligned.

### Changed
- **Documentation metadata uses the canonical `agent-swarm.dev` identity** (#1077) — public titles, descriptions, and social metadata now name the domain consistently without changing the npm package name.

### Fixed
- **Terminal task results are consistently first-call-wins in MCP** (#1082) — conflicting late writes are reported instead of silently discarded, identical retries remain idempotent, and an explicit `force` correction can replace result text without replaying completion side effects.
- **Slack task threads avoid duplicate status and outcome messages** (#1079, #1081) — routine lifecycle receipts stay in the task tree, and a completed task that already used `slack-reply` receives only a compact outcome card.
- **Worker bootstrap keeps Claude session state writable after privileged setup** (#1078) — the entrypoint restores ownership of `/home/worker/.claude` before starting the non-root harness, preventing `session-env` permission failures.

## [1.126.1] - 2026-08-03

### Changed
- **Repository and package metadata use the canonical `agent-swarm.dev` identity** (#1076) — public descriptions and installable-app surfaces now name the domain consistently without changing the npm package name.
- **Bundled KV guidance now documents concurrency-safe state layouts** (#1068) — `kv_set` is an unconditional overwrite without compare-and-swap, so the guide recommends per-writer keys, assemble-on-read fan-in, and concurrent testing.
- **Worker harness pins now track Pi 0.83.0 and OpenCode 1.18.11** (#1071) — the worker image and runtime dependencies move to the latest compatible weekly releases.

### Fixed
- **Durable script-workflow agent steps cannot resolve an unrelated same-context task** (#1072) — replay lookup only accepts `script-run-step` tasks and polling stays pinned to the selected task ID.
- **Slack v2 task trees and outcome cards no longer create permalink unfurls** (#1070) — cross-message links were removed while task links and compact agent/task provenance remain available.
- **Script-workflow label linting follows TypeScript syntax scope** (#1073) — repeated literal labels are rejected inside real loops and iteration callbacks without false positives from nearby or text-like loop syntax.

## [1.126.0] - 2026-08-02

### Added
- **Slack threads can opt in to one persistent task tree with streamed outcome cards** (#1056) — `SLACK_RENDER_V2=true` replaces automatic per-task relays with a restart-safe tree, complete Markdown outcomes, direct-ask reply links, and optional Block Kit payloads for explicit Slack tools.
- **Durable script workflows now wait for agent tasks to finish by default** (#1059) — `ctx.step.agentTask` polls the same replay-safe task through terminal status, supports bounded timeouts and failure policies, and preserves concurrent `Promise.all` fan-out.
- **Worker and lead containers now wait for control-plane readiness before bootstrapping** (#1060) — the entrypoint polls `/health` before provider setup and fails clearly after the configurable `WORKER_API_READY_TIMEOUT_SECONDS` deadline.

### Changed
- **Pull-request feedback now includes comparable CI timing data while root tests finish faster** (#1062, #1064) — Merge Gate shards the root suite across isolated runners and reports wall-clock and compute timings for PR and `main` actions.

### Fixed
- **Slack v2 activation and rendering avoid historical backfill and preserve complete outcomes** (#1063, #1065) — a durable activation watermark excludes old threads, runtime kill-switch checks stop in-flight rendering, and tree rows keep accurate progress, result, and trigger links.
- **GitHub integration ignores reviews authored by the swarm bot itself** (#1058) — self-authored review webhooks are dropped before sender resolution and inline-comment fetching without weakening third-party fail-open delivery.

## [1.125.0] - 2026-07-31

### Added
- **Codex tasks now receive queued steering through managed lifecycle hooks** (#1036) — worker images install trusted `SessionStart`, `PostToolUse`, and `Stop` hooks that deliver pending messages at tool-call boundaries instead of immediately promoting them to follow-up tasks.

### Changed
- **The root test command now reports the file responsible for timeout failures** (#1033) — `bun run test:root` runs test files through an attributable wrapper while preserving the suite's existing timeout budget.

### Fixed
- **Oversized MCP results stay bounded for agents without starving scripts of data** (#1032, #1037) — model-facing responses spill recoverable full values to private, expiring KV pointers, while `ctx.swarm.*` receives complete scrubbed SDK responses up to a loud 64 MiB safety limit.

## [1.124.0] - 2026-07-30

### Added
- **MCP tools now return one consistent, machine-checkable result contract** (#1023) — tools use `SwarmToolResult` helpers and loose output schemas so text and structured payload channels agree, while script authors get an explicit args-first entrypoint contract and promotion-safe `ScriptContext` typing.
- **Anonymous telemetry now measures activation prerequisites without collecting identifiers** (#1024) — events record boolean embedding/notification availability plus allow-listed install method and onboard preset metadata.
- **The dashboard model picker now follows a live models.dev catalog** (#1022) — the API refreshes a slim provider catalog at boot and every 12 hours, while the UI keeps the bundled snapshot as an in-flight and outage fallback.
- **Releases now publish distinct full and slim worker images** (#1021) — both variants include every harness, while the slim target omits browser automation, build toolchains, local databases, and other production extras for faster CI and E2B use.

### Fixed
- **Truncated delegated-task results are delivered before Slack tree cleanup** (#1020) — full output is split into safe Block Kit chunks, marked delivered after success, and retried before the terminal tree is removed.
- **Workflow run listings are bounded and slim by default** (#1028) — MCP pages default to 20 rows, cap at 100, replace unbounded context payloads with a 400-character trigger summary, and retain explicit full retrieval through `get-workflow-run` or `includeContext`.
- **Existing installs no longer receive a fabricated install timestamp during telemetry upgrades** (#1026) — installs without a historical anchor omit the field so downstream analysis can use the first observed event.
- **Post-contract MCP verification gaps are closed** (#1027) — script type diagnostics remain one-per-entry, generated SDK workflow pagination matches the HTTP bridge, and task/tool result paths satisfy the shared result gate.

## [1.123.0] - 2026-07-29

### Added
- **Running tasks can now receive durable mid-run steering** (#1014) — MCP, HTTP, script, dashboard, and opt-in Slack surfaces can queue context or request an interrupt, with provider capability reporting, auditable delivery states, and a safe degradation ladder to queued input or follow-up tasks.
- **Operators can tune non-secret swarm settings from the dashboard** (#1017) — Settings → Configuration exposes cataloged feature flags, thresholds, integration toggles, and runtime defaults with type-aware controls, value-source indicators, reset actions, and restart-required guidance.

### Fixed
- **Devin credential health checks now use the supported v3 API** (#1016) — `cog_` keys are validated against `/v3/self` instead of the deprecated v1 sessions endpoint, preventing valid Devin workers from being benched by a false 403.
- **Steering documentation now matches opencode's verified queue-only capability** (#1014) — MCP and docs-site references no longer promise an abort-and-re-prompt interrupt that live E2E found undeliverable.

## [1.122.0] - 2026-07-28

### Added
- **Memory search now enables mature hybrid and graph-linked retrieval by default** (#1002) — reciprocal-rank fusion and one-hop memory-link expansion improve recall out of the box, while `MEMORY_HYBRID_SEARCH=0` and `MEMORY_GRAPH_EXPANSION=0` retain explicit rollback paths.
- **Agent appearance search now spans hundreds of curated Lucide icons** (#1011) — the dashboard picker supports normalized natural-word search, capped result sets, zero-result feedback, and stable deterministic fallback icons for existing agents.
- **All OpenRouter consumers now support gateway routing** (#1010) — `OPENROUTER_BASE_URL` consistently routes pi, opencode, Codex/session summarizers, internal AI calls, credential checks, and raw-LLM or validation workflow nodes through an OpenAI-compatible endpoint without changing direct-OpenRouter defaults.

## [1.121.0] - 2026-07-27

### Added
- **Sessions can now use concise custom display titles** (#1000) — operators can rename a session inline from its header, search by either the custom title or original task text, and clear the title to restore the task-text fallback across the sidebar, mobile picker, header, and breadcrumbs.
- **Agent profiles now support custom Lucide icons and colors** (#1001) — the dashboard appearance picker, profile API, and `update-profile` MCP tool preserve explicit custom avatars while allowing `null` to restore the deterministic default.
- **Claude Opus 5 is available across model registries** (#1004) — direct Claude and Claude Managed Agents surfaces recognize `claude-opus-5`, the `opus` shortname resolves to it, and context/pricing metadata covers the new model.

### Changed
- **Worker harness pins now track the latest compatible weekly releases** (#1006) — the worker image ships Claude Code 2.1.220, pi 0.82.1, Codex 0.145.0, and OpenCode 1.18.5.

### Fixed
- **Background integration reload failures no longer escape as unhandled rejections** (#1001) — the fire-and-forget reload path now matches its documented error-swallowing contract, preventing ordering-dependent test and runtime failures after a logged reload error.

## [1.119.6] - 2026-07-24

### Changed
- **GitHub Actions are now pinned to immutable commit SHAs** (#991) — all 26 workflow action references are locked to reviewed revisions, reducing supply-chain drift while preserving Dependabot-managed updates.

### Fixed
- **Scripts-only MCP gating tests now isolate pending config reloads** — the suite drains process-global reload state before installing fake integration credentials, preventing leaked Slack connections and gating races from failing otherwise-green CI runs.

## [1.119.5] - 2026-07-23

### Changed
- **Worker harness pins now track the latest compatible weekly releases** (#987) — the worker image ships Claude Code 2.1.217, pi 0.81.1, Codex 0.145.0, and OpenCode 1.18.4, with pi adapters migrated to the new runtime-scoped authentication APIs.

### Fixed
- **Inline workflow scripts now honor their configured timeout end to end** (#986) — `config.timeout` governs both the script executor and the outer step watchdog, so network-heavy nodes can run beyond the default 30-second limit without premature cancellation.

## [1.119.4] - 2026-07-20

### Changed
- **The documentation site now includes release notes for the week of 2026-07-20** (#982) — the weekly release summary captures the latest Agent Swarm changes and keeps the docs index current.

### Fixed
- **OAuth-backed script credential bindings now resolve through the credential broker** (#983) — `authKind: oauth` bindings use provider tokens instead of being rejected as missing config secrets.

## [1.119.3] - 2026-07-18

### Fixed
- **Late agent-fs provisioning now activates shared storage without an API restart** (#978) — provisioning and config reloads re-select the filesystem provider, while the new tenant-authenticated shared-org invite endpoint lets control planes add customers through the API-owned bootstrap identity without exposing its key.

## [1.119.2] - 2026-07-16

### Fixed
- **Evaluation sandboxes no longer pollute production telemetry cohorts** (#974) — API and worker sandboxes pin `DESPLEGA_TELEMETRY_ENV=test` while the API keeps `NODE_ENV=production`, preserving production runtime behavior without counting eval traffic as production usage.
- **The README star-history chart is self-hosted and refreshable again** (#975) — committed light and dark SVGs replace the broken third-party embed, with an authenticated weekly workflow that opens a normal reviewable update PR.

## [1.119.1] - 2026-07-15

### Changed
- **Daily release metadata now reflects the v1.119.0 documentation release** (#973) — package, chart, OpenAPI, and generated API-reference versions advance together for the patch release.

## [1.119.0] - 2026-07-14

### Added
- **Experimental scripts-only MCP mode now supports coordination through a compact code-mode surface** (#969) — `SCRIPTS_ONLY_MCP` trims the external MCP catalog to eight script tools while preserving the full SDK behind `script-run`, adds per-agent/repository/global configuration, ships six coordination seed scripts, and includes a ready-made experiment stack plus measured harness guidance.

## [1.118.0] - 2026-07-12

### Added
- **Canonical asset namespace keys now group related swarm resources across their lifecycle** (#963) — tasks, workflows, schedules, pages, and provider-backed files support shared or personal namespace keys, inheritance, exact/prefix filtering, audited metadata-only moves, and cross-entity discovery without replacing their existing IDs or routing context.

### Fixed
- **Favorites now work with hosted dashboard operator authentication** (#967) — page, workflow, and schedule favorites resolve to a stable operator principal scope, persist across API-key rotation, and remain isolated from user-scoped favorites.

## [1.117.0] - 2026-07-11

### Added
- **Dashboard catalogs now have URL-backed search and composable filters** (#961) — Pages, Approval Requests, and workflow definitions gained consistent filter bars, list-specific facets, clear actions, pagination reset, and distinct no-match states while preserving existing sorting behavior.
- **Task dispatch now guards Slack routing coherence before work starts** (#960) — `send-task` validates channel/thread pairs against the parent task and Slack context key, rejects accidental cross-thread delivery, and exposes an audited `overrideSlackContext` escape hatch for intentional handoffs.

### Changed
- **The worker image now ships Codex CLI and SDK 0.144.1** (#959) — the pinned runtime supports GPT-5.6 models, aligns the baseline config with `gpt-5.6-terra`, and uses the current `codex plugin add` command so bundled context-mode installation remains active.

### Fixed
- **Dashboard filtering now queries the complete candidate set** (#964) — Approval Request status filtering happens before the row limit, and Pages are fetched in bounded batches so older or later matching records are not hidden from search and facets.
- **Inherited Slack routes are normalized atomically at persistence boundaries** (#960) — channel/thread backfill follows the Slack context key as a unit and residual divergence is corrected and surfaced through telemetry instead of risking a misdirected completion.

## [1.115.0] - 2026-07-10

### Added
- **Routing affinity now gates every pool consumer against the original assignee's role/capabilities** (#954) — resumes, reboot-sweep retry children, and fresh tasks declaring `requiredCapabilities` (`send-task`/`task-action create`) carry a `routingAffinity` snapshot; worker poll auto-claim, `task-action claim`, and the heartbeat's pool auto-assign all use the same eligibility gate, and affinity-tagged pool tasks with zero eligible registered agents escalate to the Lead instead of landing on an arbitrary idle worker.
- **Script API connections can now return raw HTTP responses on demand** (#952) — `ctx.api.*` callers can opt into raw status/header/body access for binary payloads and non-2xx inspection instead of always getting parsed JSON or thrown HTTP errors.
- **Codex now supports the GPT-5.6 Sol, Terra, and Luna model family** (#958) — the new models are available in the catalog, pricing snapshot, UI picker, eval matrix, and portable tier defaults (`smart`/`ultra`, `regular`, and `smol` respectively); GPT-5.6 also exposes the Codex-only `max` reasoning effort when the selected model advertises it.

### Changed
- **User-token RBAC admission now covers more MCP-user and route-backlog surfaces** (#951) — favorites, skills, MCP servers, scripts, and related tool admission paths are now wired through the role engine with tighter secret access posture.
- **The dashboard home now centers on an activity timeline instead of the legacy graph stack** (#945) — overlapping task lanes, parent/child hover links, burst clustering, zoom controls, and a unified home surface replace the older canvas/table/dashboard split.
- **The worker image trims extra Claude-side surfaces by default** (#943) — bundled skills, remote control, Claude AI connectors, and several unneeded built-in tools are disabled in the default Claude config to reduce context/tooling bloat inside worker sessions.
- **Slack-originated delegated tasks now deliver substantive prose results inline in the originating thread** (#957) — completions still avoid duplicates after `slack-reply`, keep primary-attachment deliverables compact, and truncate oversized output with a link to the full task.

### Fixed
- **UI-created tasks can attribute `requestedByUserId` correctly in trusted shared-key deployments** (#953) — operators can opt into a body-field fallback with `TRUST_BODY_REQUESTED_BY_USER_ID=true` without reopening the default anti-spoofing path.
- **Per-agent setupScript failures are non-fatal by default after the v1.106.0 privilege hardening** — `STARTUP_SCRIPT_STRICT` now defaults to `false`, so worker pods continue booting when a per-agent `/workspace/start-up.*` script still contains root-only commands. Set `STARTUP_SCRIPT_STRICT=true` to keep fail-fast behavior.
- **Playwright and browser-automation tasks now have the Chromium runtime libraries they need in the worker image** (#946) — the bundled browser can launch without per-agent `apt` bootstrap workarounds.

### Migration notes
- **v1.106.0 setupScript privilege boundary:** per-agent `setupScript` and `/workspace/start-up.*` hooks now run as the unprivileged `worker` user after the container drops privileges, and the worker image no longer includes blanket passwordless sudo (#865, #866). Move root-requiring steps such as system package installs, `/usr/lib` global npm writes, service ownership changes, or local database bootstrap into the admin-controlled global `SETUP_SCRIPT` config, into the worker image, or into the built-in optional service toggles. Keep per-agent setup user-level, for example `bun i -g` or `npm config set prefix "$HOME/.npm-global"`.

## [1.114.0] - 2026-07-09

### Added
- **Script connections now cover OpenAPI, GraphQL, and proxied MCP clients with OAuth-aware credential bindings** (#934) — lead-managed connections can generate typed `ctx.api.*` and `ctx.mcp.*` surfaces, scheduled/workflow/external script runs receive the same connection context, and the dashboard now has first-class connections and OAuth-app management.
- **Page deletion is now available as a first-class MCP tool** (#940) — agents can remove stale published pages by id or slug instead of only creating/updating them.
- **Workflow webhooks now support explicit verification formats** (#941) — triggers can declare plain HMAC, timestamped HMAC, or token-equality verification with stricter fail-closed validation.
- **RBAC role-engine admission can now be switched on for user-token REST traffic** (#935, #936) — built-in roles, bootstrap/backfill, and zero-role self-healing make per-user admission enforcement practical in hosted and self-hosted swarms.

### Changed
- **Workflow and schedule triage tooling is deeper and more scriptable** (#933) — schedules gained shallow patch updates, workflow/schedule listings expose more operational filters, and the scripts SDK can call the allowlisted triage operations directly.
- **Worker-image harness pins refreshed again** (#932) — `Dockerfile.worker` now ships Claude Code `2.1.208`, Codex `0.143.3`, and OpenCode / `@opencode-ai/sdk` `1.17.17`.

### Fixed
- **User identity resolution now fails closed on unresolved humans instead of inventing display names** (#939) — Slack, GitHub, GitLab, Jira, Kapso, and AgentMail flows all resolve through the same provider-agnostic user invariant, preventing guessed identities from leaking into tasks, approvals, or audit trails.

## [1.113.0] - 2026-07-08

### Added
- **RBAC decisions now write to a dedicated `permission_audit` log** (#922) — allow/deny checks are buffered, retained, and queryable without putting audit writes in the request path.
- **Workflow and schedule triage tooling is available across HTTP, MCP, and scripts** (#933) — schedules can be patched with shallow nullable-field updates, schedule/workflow lists expose operational filters, and the scripts SDK now routes the allowlisted schedule/workflow operations.

### Changed
- **RBAC enforcement now flows through a broader central `can()` chokepoint** (#921, #925) — more MCP tool and config mutations are checked consistently, while `swarm-config` writes/deletes and unmasked secret reads are now lead-gated by default.
- **Schedule authoring guidance now pushes the correct `targetType`** (#927) — operators are steered toward direct `workflow` and `script` targets instead of wrapping them in unnecessary agent-task schedules.
- **Script guidance now covers typed `ctx.api` connections and a single script-decision rubric** (#928, #930) — agent prompts and the `swarm-scripts` skill point workers toward typed API clients, lead-owned connection registration handoffs, and the canonical script-vs-tool policy.
- **Worker-image harness pins refreshed** (#932) — `Dockerfile.worker` now ships Claude Code `2.1.204`, Codex `0.143.0`, and opencode / `@opencode-ai/sdk` `1.17.15`.

### Fixed
- **Favorites routes can no longer fall out of RBAC coverage and OpenAPI generation** (#926) — route-import completeness is enforced so `/api/favorites` stays audited and documented.
- **Memory deletes and HTTP integration tests are more robust against cross-run state leakage** (#924) — SQLite-backed memory deletion now re-checks FTS availability on the current DB, and the integration suite no longer leaves local agent-fs test files in the worktree.

## [1.112.0] - 2026-07-07

### Added
- **Lead-gated Slack message management is now available through MCP** (#918) — registered workers can request Slack message deletion and updates through audited tools while Slack-side mutation authority remains lead-controlled.
- **First-task kickoff now resets task branches to the repository default branch** (#919) — fresh worker sessions start from the latest default branch instead of inheriting stale local branch state.

### Changed
- **Worker images now include PostgreSQL 16 pgvector support** (#920) — worker containers ship `postgresql-16-pgvector` for local and task-scoped database workflows that need vector search.

### Fixed
- **GitHub review submission no longer silently drops inline comments** (#917) — invalid or unplaceable inline PR review comments are surfaced instead of disappearing during review creation.

## [1.111.0] - 2026-07-07

### Added
- **Memory retrieval v2 is now operator-visible end to end** (#894, #915) — search can expand through linked memories, `memory-get` exposes links/backlinks, tagged memories and retrieval-source usefulness data flow through the APIs, and the dashboard memory panel now explains those metrics with clearer charts/tooltips.
- **Graceful-shutdown resumes now use the same same-agent pinning model as crash recovery** (#911) — paused work is reclaimed by the original stable-ID worker after restart, with a reaper escalation path to a Lead reroute decision when the agent never comes back.
- **Codex OAuth pool health is now actively hardened** (#914) — locked keep-warm refreshes can sweep all `codex_oauth_*` slots, refresh rejections surface actionable upstream auth errors, and boot-seeded worker auth files no longer carry live pool refresh tokens.

### Changed
- **The legacy GitHub Pages README mirror was removed** (#913) — the deleted `docs/` site and sync workflow no longer shadow `docs.agent-swarm.dev`, which is now the only maintained public docs surface.

### Fixed
- **Slack DM file uploads now reply into the visible DM tree** (#912) — task-scoped `slack-upload-file` uses the user-facing DM root when present instead of a hidden progress-message thread, while channel uploads stay attached to the original Slack thread.

## [1.110.0] - 2026-07-06

### Changed
- **Worker-image harness pins refreshed** (#909) — `Dockerfile.worker` now ships Claude Code `2.1.201`, Codex `0.142.5`, pi-coding-agent `0.80.3`, and opencode / `@opencode-ai/sdk` `1.17.13`.
- **Crash-recovery resumes pin to their own agent instead of the role-blind pool** (#911) — when the heartbeat detects a crashed worker, the `resume` task is now assigned back to the original stable-ID agent and reclaimed when it restarts instead of being released to the unassigned pool. A pin that is never reclaimed within `HEARTBEAT_RESUME_PIN_GRACE_MIN` (default 10 min) is escalated to a Lead-owned `task.reroute.decision` follow-up for explicit re-delegation.

## [1.109.0] - 2026-07-04

### Added
- **Dashboard task attachments now preview inline and render above session prompts** (#898, #900) — uploaded files are visible directly in the session timeline instead of being buried behind the lower attachment cards only.

### Fixed
- **Assigned workers now get a one-call attachment fetch recipe and local attachment previews keep the right MIME type** (#899) — task prompts include a direct `/api/fs/tasks/{taskId}/files/{attachmentId}/raw` download command, and `local-fs` persists the uploaded content type so inline previews render correctly.
- **Attachment cards in the dashboard no longer show empty shells or cancel active previews as easily** (#903, #905) — empty states are hidden and the preview loader is more resilient while files stream in.
- **Agent-fs provisioning no longer downgrades existing shared-drive members** (#904) — founder and executive swarm roles now provision as `editor`, and the native agent-fs seeder skips current members whose role is already equal or higher instead of overwriting them with a lower invite role.
- **Hosted-install telemetry now counts Swarm Cloud deployments correctly in the `is_cloud` cohort** (#901).

## [1.108.0] - 2026-07-03

### Added
- **Dashboard sessions can now create tasks with attached files and render those attachments in the drill-down sheet** (#895, #896) — the shared composer stages uploads, persists them after task creation, and shows the same task files inside both the sessions sheet and the full task detail page.
- **Agent-fs now has first-class provider-backed task attachment plumbing across API, worker, and dashboard flows** (#850) — shared-file provisioning, attachment resolution, and provider-backed download/delete paths now work cleanly for agent-authored files instead of only the old task-path upload layout.
- **Cloud app favorites and page slug routes landed in the dashboard** (#887) — operators can pin preferred cloud apps and use stable page slugs for shared routes.

### Changed
- **The dashboard, templates registry, and eval harness now live under `apps/*` in the monorepo** (#892) — build, Docker, CI, and repo docs all follow the new `apps/ui`, `apps/templates-ui`, and `apps/evals` layout.

### Fixed
- **Worker startup scripts now warn instead of crashing the worker by default after privilege drop** (#891) — per-agent setup failures log migration guidance and the pod keeps booting unless `STARTUP_SCRIPT_STRICT=true`.
- **GitHub workflow enqueues now use the GraphQL mutation path when classic auto-merge is disabled** (#890) — CI-triggered queueing stays aligned with the repo's merge-queue setup.
- **Pages can now serve video previews under the right CSP and Linear tracker tasks avoid duplicate context-key collisions** (#888, #886) — page media embeds load correctly and Linear-triggered follow-up tasks stay scoped to the right thread context.

## [1.107.0] - 2026-07-02

### Added
- **Tasks can now carry an explicit reasoning-effort level end-to-end** (#879, #883) — operators can set per-agent defaults while `send-task` and `task-action` can also persist `effort: off | low | medium | high | xhigh` directly on created tasks.
- **Schedules now support native execution targets** (#878) — a schedule can create an agent task, trigger a workflow directly, or launch a saved global script via `targetType`.

### Changed
- **Structural lint can now warn without blocking the rest of the quality gate** (#882) — the repo keeps the structural check visible while avoiding hard failures for warning-only findings.
- **Worker-image harness pins refreshed again** (#868) — the weekly Docker worker bump updates the bundled Claude Code, Codex, OpenCode, and pi-family versions.

### Fixed
- **Codex credential recovery is more stable under OAuth churn and empty-poll recovery** (#880, #881) — the runner now resets the credential poll deadlock path correctly and serializes per-slot refreshes to avoid refresh-token family revocation.
- **Memory, MCP session, and PM2 service boundaries were tightened** (#869, #870, #875) — `memory-get` now enforces ownership, owner MCP sessions reject mismatched `X-Agent-ID` headers, and `register-service` validates persisted PM2 launch metadata before saving it.
- **Worker privilege boundaries are stricter** (#865, #866) — setup-script updates are syntax-validated and audited, they run after privilege drop, and the worker image no longer grants blanket passwordless sudo.

## [1.106.0] - 2026-07-01

### Added
- **Saved scripts can now be exposed as external HTTP APIs** (#862) — swarm scripts can be published at `POST /api/x/script/<id>` with optional bearer auth, request-shape validation, usage tracking, and MCP management via `script-apis`.
- **Evals now cover orchestration substrate scenarios plus a gated UI flow** (#863, #853) — the eval harness gained broader orchestration coverage while the evals UI added a login gate for controlled access.

### Changed
- **Claude Managed Agents now default to `claude-sonnet-5`** (#861) — managed-agent setup, model registries, pricing metadata, and runtime selectors were updated for the new default.
- **The evals stack is easier to ship as a standalone service with refreshed June model configs** (#852, #860) — deployment and scenario config updates keep the eval environment aligned with the current model set.
- **Worker-image harness pins refreshed** (#868) — the weekly Docker worker bump updates Claude Code, Codex, OpenCode, and pi-family versions bundled into the worker image.
- **Environment-variable reference coverage expanded** — the docs now include missing heartbeat, workflow, script-runtime, provider, Jira, Composio, Pages, and UI dev-server settings plus corrected memory-rater variable names.

### Fixed
- **Codex loop detection now handles nested MCP args and low-cardinality ping-pong patterns correctly** (#856) — legitimate edit/test and `script-upsert`/`script-run` cycles no longer trip false-positive loop kills as early.
- **Evals infra reliability issues were tightened up across TLS, health checks, and registry cache refreshes** (#854, #855, #864) — Turso TLS bootstrap, Docker healthcheck quoting, and registry cache revalidation all fail less often.
- **Worker and setup-script privilege boundaries were hardened** (#865, #866) — per-agent setup scripts now run after privilege drop, accepted setupScript updates are syntax-validated and audited, and the worker image no longer grants blanket passwordless sudo.
- **MCP, register-service, and harness-provider security guardrails were tightened** (#869, #870, #872) — owner MCP sessions are bound to the initializing `X-Agent-ID`, PM2 service configs are validated before persistence, and harness fallback now considers available credentials instead of defaulting unconditionally to Claude.
- **Evals runs, artifacts, checks, and transcripts are more reliable and easier to inspect** (#871, #873, #876) — startup reconciles orphaned eval runs, log artifacts load through the authenticated UI helper, check descriptions are clearer, and transcripts surface final attempt outcomes plus provider-specific tool inputs.

## [1.105.0] - 2026-06-30

### Added
- **Agent Swarm now emits OTLP session cost and token metrics for every harness** (#817) — finalized session-cost records export cumulative `agentswarm.cost.usd` and `agentswarm.tokens` counters alongside the existing traces.
- **A DORA metrics community template now ships with the repo** (#848) — teams can seed a weekly DORA report playbook and schedule without building the reporting workflow from scratch.

### Changed
- **Schedule mutation gates are now relaxed for registered agents** (#847) — `update-schedule` and `delete-schedule` no longer require creator-or-lead ownership when a registered agent needs to manage an existing schedule.

### Fixed
- **Heartbeat reboot sweeps no longer cancel pre-boot stale sessions** (#846) — the concurrency-safe guard stops false crash-recovery cleanups during startup races.
- **Page exports now render full server-side PDFs** (#840) — page PDF generation keeps the complete document instead of truncating exported output.
- **Authed iframe launches now wait for the page session to be ready** (#839) — the UI avoids racing iframe startup before the backing page is available.
- **Script connection audit writes now avoid agent IDs in user audit foreign keys** (#841) — credential-binding and script-connection mutations persist canonical user attribution cleanly.

## [1.104.0] - 2026-06-29

### Added
- **Scripts credential bindings now broker outbound auth without exposing raw secrets** (#830) — scripts can use allowlisted header or query placeholder substitution instead of embedding credentials in source or arguments.
- **Scripts can now register typed OpenAPI connections** (#838) — lead-managed script connections generate `ctx.api.<slug>` clients and can attach approved credential bindings for authenticated API calls.
- **Memory recall now supports hybrid retrieval plus in-place editing** (#829) — agents can enable reciprocal-rank-fusion memory search and correct an existing memory without losing its ID or history.

### Changed
- **Scripts credential bindings now live-reload on MCP config mutations** (#837) — global config edits made through MCP tools trigger the same integration reload path as the HTTP config route, so runtime flags and broker changes apply immediately.
- **Worker-image harness pins refreshed** (#836) — the weekly Docker worker bump updates the bundled Claude Code, Codex, and OpenCode harness versions.

## [1.103.0] - 2026-06-27

### Added
- **Workers can now opt into per-repo git-hook bootstrap** (#828) — repo records accept `hooks: { enabled: true }`, the worker image bundles `install-repo-hooks.sh`, and runners invoke it after clone/refresh so repository-local hooks can be installed automatically.
- **Telemetry now covers deeper runtime lifecycle signals** (#826) — workers and schedulers emit session-cost, compaction, workflow, schedule, and provider-session completion/failure events in addition to the existing task lifecycle baseline.
- **A Code Health Reports community template now ships with the repo** (#823) — operators get a seeded community-report template out of the box instead of having to author the first version from scratch.

### Fixed
- **Runner startup no longer risks a `runningTask` TDZ during `session_init`** (#827) — provider sessions can initialize without tripping an internal runner crash during early event handling.
- **Provider stderr now persists in streamed session logs** (#824) — raw stderr events are buffered and flushed alongside normal provider log lines so debugging data is retained in task/session logs.
- **Codex edit bursts no longer trip false-positive loop detection as easily** (#821) — low-cardinality `Edit`/`Write`/`Delete` file-change batches now require a higher repeat threshold before the hook blocks the session.
- **Auto-cloned repos now hard-sync clean default branches before task execution** (#825) — worker checkouts recover more reliably from stale local branch state when reusing clean auto-cloned repositories.

## [1.102.0] - 2026-06-26

### Added
- **Scripts, workflows, and schedules now record canonical user audit attribution** (#810) — create and update flows now populate `created_by` / `updated_by` when a trusted human requester exists, covering MCP and HTTP paths while leaving pure automation writes nullable.
- **A new `taste-minimalist-skill` now ships in the default page-design seed set** (#816) — page-generation templates now include a reusable minimalist taste baseline plus the bundled license artifact for seeded skills.

### Changed
- **GitHub Pages docs now ship a first-class landing page and landing-site styling** (#814, #815) — the synced README site now has branded layout/CSS, icons, and a Pages publishing flow that matches the main landing experience more closely.

### Fixed
- **Audit-user resolution for script/workflow/schedule writes is now server-trusted instead of header-spoofable** (#810) — `X-Source-Task-Id` only contributes a requester when the named task belongs to the calling agent, and authenticated HTTP users take precedence for audit stamping.

## [1.101.1] - 2026-06-25

### Changed
- **Worker-image harness pins refreshed** (#809) — `Dockerfile.worker` now ships Claude Code `2.1.187`, Codex `0.142.0`, OpenCode `1.17.9`, and pi `0.80.2`, plus the corresponding `pi-ai` `0.80` API migration updates.

### Fixed
- **Published CLI package now works cleanly through `npx`** (#804) — the npm package now ships a built `dist/cli.js` entrypoint with a Node shebang, so `npx @desplega.ai/agent-swarm ...` runs the same commands without requiring Bun to execute the published bin.
- **Slack message extraction now keeps all text layers instead of truncating at the first summary** (#807) — `extractSlackMessageText()` now combines top-level text, legacy attachment bodies/fields/actions, and Block Kit content with exact-match dedup, so alert-style Slack threads preserve the real diagnostic payload for agents.

## [1.101.0] - 2026-06-22

### Added
- **`codex-login` accepts credential slots above 9** (#802) — the slot ceiling (`MAX_SLOT`) was raised from 9 to 31, so operators can register more than 10 Codex OAuth credentials in the sandbox pool. The rest of the stack (storage-key regex, runner enumeration, api-keys endpoint) was already unbounded; this removes the only enforced limit.

### Fixed
- **`swarm-script` workflow nodes can trigger workflows (and other fall-through MCP tools) again** (#801) — `trigger-workflow` was returning a 403 because `mcp-bridge.ts` checked the MCP tool name against the SDK method-name set. A new `isMcpToolAllowedForScripts()` check matches against MCP names, also unblocking `slack_post`, `page_create`, `schedule_*`, and other previously-403ing tools. A latent arg-name drift (`workflow_trigger` typed as `{ id; input? }` while the tool reads `triggerData`) was fixed and the generated SDK type defs regenerated.

## [1.100.4] - 2026-06-20

### Fixed
- **`swarm-script` workflow args now preserve exact-token JSON types without leaking cross-scope values** (#798, #799) — `config.args` entries written as a single token such as `{{input.payload}}` now keep native object/array/number/boolean shapes instead of stringifying them, while mixed strings still interpolate as strings and raw token resolution stays scoped to the node's local interpolation context during retries and fan-out.

## [1.100.3] - 2026-06-19

### Added
- **Memory retrieval rows now carry grouping metadata** (#780) — `memory_retrieval` records now capture a stable `retrievalId` plus per-result rank so downstream raters and analytics can group one search/get fan-out into a coherent retrieval event.

### Fixed
- **Slack auto-join now preserves the info-failure fallback while still blocking external Slack Connect channels** (#790, #792) — public internal channels still auto-join on demand, but external/shared channels now return an explicit invite-required error and a `conversations.info` failure no longer disables the original join-and-retry fallback.
- **Assistant-side Slack co-mentions no longer spawn accidental tasks** (#784) — assistant-thread messages that only mention another user are ignored unless they also mention the swarm bot, preventing side conversations from triggering lead work.
- **GitHub review tasks now include inline review comments instead of dropping body-less reviews** (#788) — submitted PR reviews fetch and append inline comments with file/line context, and large review bundles are paginated so all comments reach the worker task.
- **Claude Bridge only activates with OAuth and now preserves transcript-backed metrics again** (#789) — `SWARM_USE_CLAUDE_BRIDGE=true` now requires `CLAUDE_CODE_OAUTH_TOKEN` (otherwise the adapter falls back to stock `claude`), and the worker image pins `@desplega.ai/claude-bridge` `0.2.2` so Claude's transcript stays enabled for cost/token/event reconstruction.

## [1.100.0] - 2026-06-17

### Added
- **Configurable wall-clock timeout for `swarm-script` workflow nodes** (#776) — workflow authors can now set `config.timeoutMs` between 1s and 60s, with schema validation plus runtime enforcement aligned to the scripts-runtime wall-clock budget and CPU-time ceiling.

### Changed
- **Worker-image harness pins refreshed** (#772) — `Dockerfile.worker` now ships Claude Code `2.1.178`, pi-mono `0.79.4`, Codex CLI / SDK `0.140.0`, and opencode / `@opencode-ai/sdk` `1.17.7`.

### Fixed
- **OAuth keepalive refresh is awaited during shutdown** (#774) — shutdown now waits for the keepalive refresh path to finish so Jira webhook lifecycle cleanup and related finalization work do not race process exit, and the Slack alert path now requires an explicitly configured channel.
- **Task lifecycle telemetry emits the missing transition events again** (#773) — lifecycle updates now record the missing telemetry edge so downstream observability and reporting stay aligned with real task state changes.

## [1.99.0] - 2026-06-15

### Added
- **Memory recall-edge capture layer (Phase 1)** (#767) — `memory-search` and `memory-get` now require an explicit `intent`, retrieval events are recorded for both search and get flows, and the memory subsystem can resolve typed links to external artifacts such as GitHub PRs and agent-fs paths.
- **E2B-backed eval harness sub-project** (#737) — the new `evals/` package runs scenario × harness-config matrices against real swarm stacks, stores results in a Turso-backed libsql replica, captures transcripts and artifacts, and grades attempts with deterministic checks plus optional LLM or agentic judges.

## [1.98.1] - 2026-06-14

### Changed
- **Worker image now pins opencode CLI and SDK `1.17.4`** (#761) — the default worker build picks up the upstream opencode fixes for tool-result passthrough, better session recovery after context overflow, MCP abort handling, and clearer surfacing of content-filtered responses.

### Fixed
- **Session-end profile sync no longer overwrites lead-side profile edits** (#763) — local-harness sessions now record baseline hashes for `SOUL.md`, `IDENTITY.md`, `TOOLS.md`, `HEARTBEAT.md`, and `CLAUDE.md` at start-up, then skip unchanged files during the final FS → DB sync so `update-profile` changes made by the lead survive until the agent actually edits those files.

## [1.96.0] - 2026-06-12

### Added
- **pi-mono Bedrock mode now does real AWS probing with account-accurate model enumeration** (#738, #744) — workers can activate Bedrock SDK mode explicitly or from an `amazon-bedrock/*` model, classify AWS credential failures before task execution, and surface the exact Bedrock models the account can invoke in-region, including inference-profile-only Claude models.
- **Generic MCP OAuth authorize-request extras** (#739) — MCP server definitions can now attach provider-specific `extraAuthorizeParams` such as `access_type=offline` and `prompt=consent` without bespoke server code, while reserved OAuth parameters remain protected from override.

### Changed
- **Skill bundles now sync across local harness filesystems** (#740) — the worker mirrors the installed skill set into Claude, pi-mono, Codex, opencode, and shared `.agents` directories, and refreshes the bundled `agent-fs` CLI to `0.7.5`.
- **Docker release notifications now carry the resolved package version end-to-end** (#742, #746) — the image publish workflow notifies Swarm Cloud with the release version instead of only commit-derived context, keeping downstream release records aligned with package tags.
- **Persisted logs and task text get broader secret scrubbing coverage** (#743) — runtime-fetched config secrets are now registered for redaction, and more token patterns are scrubbed before session logs, task progress, outputs, and failures hit the database.

### Fixed
- **Slack watcher restart state is durable** (#727) — tracked Slack thread messages survive restarts, preventing duplicate task creation or duplicate completion chatter after a reboot.
- **pi-mono Bedrock runtime errors surface as structured failure categories** (#731) — AWS SDK failures now preserve actionable auth/access/throttle/model diagnostics instead of collapsing into vague runtime errors.
- **Workflow property-match aliases resolve correctly again** (#734) — compatible alias forms for property-match inputs no longer fail validation during workflow execution.
- **Boot-time historical log scrubbing avoids false candidate matches** (#745) — the one-time scrubber now chooses rows and token boundaries more precisely, reducing accidental misses and over-matches.

## [1.95.0] - 2026-06-11

### Added
- **First-class Bedrock auth mode for pi-mono** (#738) — pi-mono can now use Bedrock credentials directly and probe credential availability so AWS runtime/auth failures are surfaced before a task gets deep into execution.
- **Generic extra MCP OAuth authorize parameters** (#739) — MCP OAuth connections can now pass provider-specific `extraAuthorizeParams` through the authorize flow without one-off server code for each provider.
- **Skill sync across harnesses with agent-fs 0.7.5** (#740) — runtime skill bundles now sync across harness environments, and the bundled agent-fs version is refreshed for the latest shared-filesystem behavior.

## [1.94.0] - 2026-06-11

### Added
- **Portable model tiers across tasks, schedules, workflows, and UI** (#719) — task authors can now express provider-agnostic intent with `modelTier` (`smol`, `regular`, `smart`, `ultra`), while each worker resolves that tier to a concrete model at claim time based on its harness/provider and local overrides.
- **Memory rating nudges in retrieval responses** (#724) — `memory-search` and `memory-get` now return task-context-aware `rateHint` guidance so agents can immediately call `memory_rate(...)` on useful or misleading memories.
- **Non-blocking embeddings on worker boot** (#716) — startup no longer stalls on embeddings-related work, reducing time-to-ready for worker sessions.

### Changed
- **Claude Bridge pin and worker-image defaults refreshed** (#730, #721, #718, #712) — `Dockerfile.worker` now pins `@desplega.ai/claude-bridge` `0.1.12` and ships Claude Code `2.1.170`, pi-mono `0.79.1`, Codex CLI `0.139.0`, and opencode / `@opencode-ai/sdk` `1.16.2`.
- **Bundled pricing and model-selector metadata refreshed** (#713, #720, #717, #733) — the built-in pricing registries were resynced, pinned models.dev entries are preserved during refreshes, and the UI now exposes Claude Fable 5 alongside the updated model catalog.

### Fixed
- **Slack tools now auto-join public channels on `not_in_channel`** (#710) — `slack-read`, `slack-post`, `slack-reply`, and `slack-start-thread` join public channels and retry once instead of failing outright; private channels now return a clear `/invite` instruction.
- **Slack watcher restart dedupe is durable** (#727) — Slack watcher message tracking now persists across process restarts so already-seen messages are not recreated as fresh tasks after a worker/API restart.
- **Workflow property-match input aliases resolve correctly** (#734) — workflow validation now accepts the intended property-match input aliases instead of rejecting compatible route-porting shapes.
- **Worker runtime failures are easier to diagnose and less noisy** (#723, #715, #731) — skill-sync permission issues are corrected at boot, credential selection is model-aware, session logs include better harness metadata, task failures now surface the Claude Bridge pane tail, and pi-mono/Bedrock AWS SDK failures emit structured categories instead of being laundered as empty success.

## [1.93.0] - 2026-06-10

### Added
- **Per-task harness variant capture and task-detail badge** (#699) — workers now record which harness variant actually executed a task (for example `claude` stock vs bridge, plus provider version metadata), and the dashboard surfaces that directly on the task detail view for faster debugging.
- **`fable` model shortname across task and schedule entry points** (#709) — `send-task`, `task-action`, and schedule creation/update flows now accept `fable`, with provider-specific mappings, pricing, and context-window sizing wired in.
- **Script-runtime GitHub egress substitution** (#708) — sandboxed scripts can now call allowlisted GitHub endpoints using the default `GITHUB_TOKEN` flow without exposing the raw secret value to the script itself.
- **Worker image ships optional PostgreSQL 16 tooling** (#702) — `Dockerfile.worker` now includes PostgreSQL 16 binaries and an entrypoint-backed `scripts/init-local-postgres.sh` helper for opt-in local database bootstrapping inside worker containers.

### Changed
- **Worker-image harness pins refreshed** (#712) — `Dockerfile.worker` now ships Claude Code `2.1.170`, pi-mono `0.79.1`, and Codex CLI / SDK `0.139.0` (opencode / `@opencode-ai/sdk` stay at `1.16.2`).
- **Bundled model pricing metadata refreshed** (#701, #713) — the daily models.dev syncs updated the built-in pricing data that powers model-cost lookups and related guidance.

### Fixed
- **Slack tools now auto-join public channels** (#710) — `slack-read`, `slack-post`, `slack-reply`, and `slack-start-thread` recover from `not_in_channel` by joining the public channel and retrying, instead of failing; private channels surface a clear "invite the bot with `/invite` first" error. The bundled `slack-manifest.json` now includes the `channels:join` bot scope.
- **Codex credential pools now fail over across key types** (#706) — when one Codex credential source is exhausted, the runner can fall back between `OPENAI_API_KEY` and `codex_oauth_*` pools instead of reusing a known-rate-limited slot, and successful tasks clear stale rate-limit marks.
- **Worker skill refresh now writes to the worker filesystem safely** (#707) — runtime skill refreshes now write managed `SKILL.md` bundles to the local worker disk and avoid wiping the skill cache on transient list-fetch failures.

## [1.92.2] - 2026-06-09

### Added
- **`compound-insights` now reports script usage and spend snapshots** (#695) — the global script now distinguishes authoritative `script_runs` totals from MCP-call log signals, adds per-script run metrics, and surfaces cost/token honesty rails in the same operational report.

### Changed
- **Worker-image harness pins refreshed** (#698) — `Dockerfile.worker` now ships Claude Code `2.1.168`, pi-mono `0.78.1`, Codex CLI / SDK `0.137.0`, and opencode / `@opencode-ai/sdk` `1.16.2`.
- **Bundled model pricing metadata refreshed** (#692) — the daily models.dev sync updated the built-in pricing data that powers model-cost lookups and related guidance.

### Fixed
- **Dependent tasks now cascade-fail on upstream non-success terminal states** (#697) — tasks that depend on a failed, cancelled, or superseded parent no longer stay blocked forever; the system now recursively marks them failed with a descriptive reason and reports the impact in the lead follow-up.
- **Memory search reranking now filters noise and respects source quality** (#696) — memory retrieval now applies source-aware recency, a minimum similarity floor, response-side embedding-dimension validation, and protected manual-memory handling so relevant memories outrank recent noise.

## [1.92.1] - 2026-06-07

### Added
- **Complex skill file foundation** (#680) — skills can now store bundled reference files in the database, sync those files into local provider skill directories, expose file CRUD over `/api/skills/{id}/files*`, and let agents fetch bundled references on demand via the new `skill-get-file` MCP tool.

### Changed
- **Bundled model pricing metadata refreshed** (#682) — the daily models.dev sync updated the built-in pricing data that powers model-cost lookups and related guidance.

### Fixed
- **Memory KNN queries now cap `k` and purge expired rows first** (#684) — oversized nearest-neighbor requests no longer overrun the memory index path, and expired rows are cleaned before search to keep recall stable.

## [1.92.0] - 2026-06-05

### Added
- **Durable script workflow runs** (#653, #656, #657, #659, #663) — script workflows can now run in the background with persisted runs, journaled step state, dashboard visibility, and three new MCP tools: `launch-script-run`, `get-script-run`, and `list-script-runs`.
- **Salesforce Hosted MCP Server setup guide** (#660) — the docs now include an end-to-end Salesforce OAuth guide covering External Client App setup, required `mcp_api` scopes, manual client registration, and common redirect / scope pitfalls.

### Changed
- **Claude Bridge toggle for the Claude harness** (#664) — `SWARM_USE_CLAUDE_BRIDGE=true|1` now routes spawned Claude sessions through the installed `claude-bridge` binary from pinned package `@desplega.ai/claude-bridge@0.1.8`, a Desplega-owned `claude -p` drop-in that drives interactive Claude Code through `tmux` for subscription-pool runs. The env is reloadable via `swarm_config`; `false|0|unset` keeps the normal `CLAUDE_BINARY` path.
- **Legacy Claude bridge binaries are now a deprecated compatibility path** (#664) — existing direct `CLAUDE_BINARY` bridge deployments keep working, including tmux fail-fast and trust pre-seed behavior, but now emit a deprecation warning pointing operators to `SWARM_USE_CLAUDE_BRIDGE=true`. Docs and runbooks now recommend claude-bridge.
- **Codex credits-exhausted cooldown is operator-tunable** (#668) — the dedicated cooldown for workspace-credits-exhausted Codex OAuth slots now resolves from `swarm_config`, validates strictly, and updates live without restarting workers.

### Fixed
- **Slack thread reads now include attachment-only and Block Kit-only roots** (#658) — `slack-read` and worker thread-context extraction now recover text from alert-style Slack payloads, so Datadog / PagerDuty / GitHub threads no longer appear empty to the swarm.

## [1.90.0] - 2026-06-03

### Added
- **`x` command + `swarm_x` Composio bridge** — Agent Swarm now exposes a thin external-route surface for approved third-party operations. Humans can run `agent-swarm x composio ...`, agents can call `swarm_x`, and the docs now cover the shared workflow.
- **Config-driven metrics dashboards** (#626) — operators can define read-only SQL dashboards, version them, and render them in the UI without shipping bespoke frontend code. Includes the `create_metric` MCP tool and the metrics definitions HTTP surface.
- **Attio integration card + bundled interaction skill template** (#632) — the integrations catalog now exposes Attio alongside a reusable skill template for CRM record/query workflows.

### Changed
- **Requester profile guidance now propagates into task prompts** (#628) — when a canonical user has a `role` or `notes`, the runner injects a `Requester Profile` section so agents can match tone and depth without weakening task or safety constraints.
- **GitHub task cancellation is runtime-configurable** (#634) — PR/issue unassign and review-request-removal events still cancel linked tasks by default, but each behavior can now be disabled independently through `swarm_config`.
- **User-token attribution now survives REST task/workflow entry points** (#621) — REST-authenticated calls carry canonical-user attribution through task creation and downstream workflow execution for better auditability and requester-aware behavior.

### Fixed
- **Heartbeat can dispatch auto-assigned pool tasks correctly** (#622) — crash recovery no longer misses work that was auto-assigned from the pool before the heartbeat sweep.
- **Heartbeat crash-recovery resume loops now stop cleanly** (#637) — the heartbeat supersede/resume path now respects the generation budget and avoids the race that could create duplicate resume attempts.

### Added
- **System-default `swarm-scripts` skill + bundled templates in Docker images** (#614) — the repo now ships a built-in scripts skill/decision rubric as a system-managed default, and both `Dockerfile` and `Dockerfile.worker` copy `templates/` into the image so those defaults are present in compiled deployments.
- **Context-mode tools on all local coding harnesses** (#599) — Claude Code, Codex, and opencode workers now advertise the `ctx_*` context-mode MCP tools by default, giving every local harness the same compressed-search / fetch-and-index workflow. `CONTEXT_MODE_DISABLED=true` remains the per-worker escape hatch.
- **E2B dispatch CLI** (#574) — new `agent-swarm e2b` subcommands build/publish templates and start API or worker sandboxes on demand for CI and Dockerless smoke-test workflows.
- **E2B swarm lifecycle CLI v1** (#601) — `agent-swarm e2b` now covers grouped swarm operations end-to-end: interactive/headless `start-stack` launches an API, a lead, and N workers; `e2b swarms list|info|kill|add|logs` manages those groups by slug; `e2b extend` resyncs live TTLs; and role-scoped `--api|lead|worker-{env-file,secret}` flags layer per-role runtime config on top of shared env.
- **Codex subprocess session runner** (#581) — Codex tasks now execute inside a throwaway `codex-session-runner` child process that receives config over stdin and streams structured events/results back over stdout, isolating `@openai/codex-sdk` state to one task at a time and keeping the long-lived worker runner's heap flat.
- **Universal follow-up context preamble across all harnesses** (#567) — child tasks now receive a bounded parent-context summary before execution, so follow-up continuity works on non-resumable providers (`pi`, `opencode`, `devin`) as well as resumable ones. The immediate parent contributes task/output/artifact detail, older ancestors are pointer-only, and `CONTEXT_PREAMBLE_MAX_TOKENS` caps prompt growth.
- **Native Kapso / WhatsApp integration** (#560) — Agent Swarm now supports native inbound WhatsApp routing via Kapso. Lead-only `register-kapso-number` / `unregister-kapso-number` MCP tools provision number routing through the swarm's native webhook, inbound messages are verified and deduped before creating `kapso-inbound` tasks or dispatching workflows, and new `send-whatsapp-message` / `reply-whatsapp-message` MCP tools cover the common outbound text path while the `kapso-whatsapp` skill handles templates, media, and reactions.
- **User-facing MCP token flow for canonical users** (#536) — operators can now mint one-time plaintext MCP tokens for a user, revoke them later, and manage the flow through the People/user registry surface. This adds the user-token API routes and makes the canonical-user model usable for end-user MCP auth flows.
- **Per-task skill hot-reload across local harnesses** (#555) — between tasks the worker polls a cheap `GET /api/agents/:id/skills/signature` endpoint and only re-syncs `~/.claude/skills/`, `~/.pi/agent/skills/`, and `~/.codex/skills/` when the installed-skill set has actually changed. Newly installed / uninstalled skills now appear on the next task without restarting the worker. Foreign skills (`SKILL.md` files not owned by the swarm) are preserved across re-syncs; sync failures retry on the next tick instead of blocking the runner. New `src/utils/skills-refresh.ts` extracts the refresh helper from the runner. The `claude-managed` provider is unaffected — sessions run in Anthropic's sandbox and skills are uploaded out-of-band.
- **Integrations UI: `AGENTMAIL_API_KEY` required on AgentMail card** (#547) — the AgentMail integration card in the dashboard now declares `AGENTMAIL_API_KEY` as a required config field so operators can wire AgentMail through the standard integrations flow instead of editing env files.
- **Pointer-based task attachments + Slack/UI relay (Phase 1 + 2a)** (#537, #540, #542, #545) — agents can attach pointer-based artifacts (agent-fs paths, URLs, shared-fs paths, swarm Pages) to a task via `store-progress`. Migration 072 adds the `task_attachments` table (agent_tasks untouched — joined at read time in `get-task-details`); 073 adds nullable `agent_fs_org_id` / `agent_fs_drive_id` so agent-fs attachments resolve to `${AGENT_FS_LIVE_URL}/file/~/<org>/<drive>/<path>` live URLs. `store-progress` now also auto-resolves missing `orgId` / `driveId` on `agent-fs` attachments from the new `AGENT_FS_DEFAULT_ORG_ID` / `AGENT_FS_DEFAULT_DRIVE_ID` swarm-config keys (scope precedence: agent > global) — per-row IDs always win, and the `constants.ts` env-var fallback stays as a secondary path for self-hosters without a config DB. `store-progress` accepts up to 20 attachments per call (any call — progress or completion); appends are append-only with sha256 dedup (falls back to `(kind, pointer, name)` tuple). Slack rendering covers both the DM/untracked `buildCompletedBlocks` path AND the dominant tree-message `updateTreeMessage` → `buildTreeBlocks` path (capped at 10 attachments per tree message with a `… and M more …` context footer to stay inside Slack's 50-block / 40 KB limits). UI mirrors the resolver through `import.meta.env.VITE_AGENT_FS_*`.
- **`send-task` + `resolve-user`: requestedByUserId inheritance, externalIds in response, userId lookup** (#538) — `send-task` accepts `requestedByUserId` and auto-inherits it from the caller's current task so the original human's identity flows through multi-hop lead → worker → child delegations (lets a child running `gh pr create --assignee` resolve the GitHub handle). `resolve-user` now accepts `userId` as a third alternative to `{kind, externalId}` and `email`, and the response includes `externalIds: Array<{kind, externalId}>` so callers can reverse-look up platform handles from a canonical user ID.
- **Codex OAuth multi-credential pool** (#517) — `src/commands/codex-login.ts` + `runner.ts` support a pool of Codex OAuth credentials so multiple Codex-provider workers can share a rotating credential pool instead of all colliding on a single auth slot. Useful when running fleet-scale Codex workers under one ChatGPT account.
- **Seed catalog with 10 built-in global scripts** (#519) — `package.json` ships a curated set of 10 swarm-shared TypeScript scripts seeded into the catalog on first boot so the `script-search` / `script-run` MCP surface is non-empty out of the box. Authors of new global scripts can extend the seed list rather than starting from scratch.
- **Filter-aware pagination + generic `get-metrics` endpoint** (#530) — list endpoints now compute `total` against the same filter set as the result page (instead of the unfiltered table), so dashboard pagination is accurate when filters are active. New generic `get-metrics` MCP tool + `/api/metrics` route exposes ad-hoc swarm metrics without needing per-shape endpoints; see `src/tools/get-metrics.ts` for the supported metric keys.
- **OTel: `http.route` attribute, nested API child spans, split `service.name`, HTTP semconv attrs, named MCP tool spans** (#528, #531, #535) — API request spans are now named by route template (`GET /api/tasks/:id`) instead of a hardcoded `http.server`, with nested child spans per API handler. `resolveServiceName()` splits the per-role `service.name` so API / worker / MCP processes don't collapse onto a single `agent-swarm` service in SigNoz (#535 pins the resource detectors to `host`/`os`/`process` — dropping `envDetector` — so `OTEL_SERVICE_NAME` from a shared env doesn't silently overwrite the explicit per-role value). Adds the standard OTel HTTP server semconv attrs (`server.address`, `url.scheme`, `network.protocol.version`, `user_agent.original`) and names server-side MCP tool spans `mcp.tool <tool-name>` for readability in the trace tree. Cardinality stays bounded (tool names are a fixed enum).
- **Link Claude Code spans into worker trace via `TRACEPARENT`** (#516) — the worker now propagates a W3C `traceparent` header into the Claude Code subprocess so Claude Code's own spans nest under the worker task span in SigNoz/Jaeger. End-to-end trace coverage now spans MCP tool call → worker task → Claude Code internals in a single trace tree.

- **Humans as first-class users + People page redesign** (#500) — major refactor landing the canonical user-identity surface. Migration 064 adds `user_external_ids` (PK `kind+externalId`), `user_tokens` (with `tokenPreview`), and `user_identity_events` (10-type CHECK enum), plus new `users` columns `metadata`, `dailyBudgetUsd`, `status`. Drops the four inline-UNIQUE identity columns (`slackUserId` / `linearUserId` / `githubUsername` / `gitlabUsername`) — payloads using the old field names now fail Zod validation at runtime (no compatibility shim). New `src/be/users.ts` exposes the API-side identity helpers (`find{ById,ByExternalId,ByEmail}`, `findOrCreateUserByEmail`, `linkIdentity` / `unlinkIdentity`, `mintToken` / `revokeToken` / `resolveUserByToken`, `recordIdentityEvent`, `fingerprintApiKey`) — every mutating helper wraps the row update + event emission in a `db.transaction`. Slack, GitHub, GitLab, Linear, and AgentMail webhook handlers are rewired to the new surface; unmapped senders are recorded under `integration:unmapped:<provider>` in the kv store (`:meta` + `:count`, 30-day TTL) so operators can triage them on the People → Unmapped tab. `manage-user` / `resolve-user` MCP tools now take `identities: [{kind, externalId}]` declaratively (update path computes the diff and emits `identity_added` / `identity_removed`); email-alias edits emit `email_added` / `email_removed`. New `aswt_<base62>` token shape is secret-scrubbed end-to-end.
- **UI: filter sessions list by active user** (#518) — sessions shell exposes a user filter so the dashboard sessions list can scope to a single canonical user across all their identities. Adds the query parameter to `useSessions` + the underlying `GET /api/sessions` route; covered by `src/tests/sessions.test.ts`.
- **CI: fail PRs with a DB migration numbering conflict** (#520) — new `.github/workflows/migration-conflict-check.yml` runs `scripts/check-migration-conflicts.sh` on every PR so two branches that both author `NNN_*.sql` with the same number can't silently land and overwrite each other on `main`.
- **Reusable scripts runtime — `script-*` MCP tools + `swarm-script` workflow node** (#493) — swarm-shared TypeScript script catalog callable across agents and from workflows. Five new MCP tools: `script-search`, `script-run`, `script-upsert`, `script-delete`, `script-query-types`. Runtime evaluates user-supplied TS in a sandboxed `Bun.spawn` subprocess wrapped in `ulimit -v 524288 -t 60 -u 32 -f 65536 -n 64`, 30s AbortController, 1 MB stdout cap. Agent identity + bearer flow as a JSON `SwarmConfigPayload` over the subprocess **stdin** — not env vars; bearer wrapped in `Redacted<string>`. SDK surface derived from the MCP tool registry at build time via `scripts/bundle-script-types.ts` against a curated allowlist (`src/scripts-runtime/sdk-allowlist.ts`). `script-upsert` runs `tsc --noEmit` against generated `.d.ts` and rejects on diagnostics; inline `script-run` skips typecheck. v1 supports `fsMode: 'none'` (per-run tmpdir) only — `'workspace-rw'` returns 501. API server owns the `scripts` + `script_versions` tables; workers + runtime invoke via HTTP.
- **`argsSchema` convention for the scripts catalog** (#505) — a script may export a Zod schema named `argsSchema`; on `script-upsert` the runtime extracts it, converts it to JSON Schema via `zod`'s `toJSONSchema`, and stores it on the catalog entry as the new `argsJsonSchema` field so callers can discover a script's argument shape before running it. The export is optional — scripts without it get a `null` `argsJsonSchema`. Adds migration `066_scripts_args_json_schema.sql`.
- **`GET /api/memory/{id}` and `GET /api/schedules` REST endpoints** — fetch a single memory by ID, and list schedules with `enabled` / `name` / `scheduleType` / `hideCompleted` query filters.
- **OpenTelemetry tracing** (#488) — API, worker, MCP, and tool execution spans exported via OTLP. Disabled unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Works with SigNoz Cloud, self-hosted SigNoz, Jaeger (via OTLP collector), Honeycomb, Grafana Tempo, and any other OTLP-compatible backend. New env vars: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` (secret-scrubbed), `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_TRACE_POLL`. Full guide at [`/docs/guides/observability-opentelemetry`](/docs/guides/observability-opentelemetry).
- **`OTEL_TRACE_POLL` flag to gate poll-loop spans** (#492) — `worker.poll` and `/api/poll` spans are now off by default; set `OTEL_TRACE_POLL=1` to re-enable. Reduces span volume by ~90% on idle workers. Same PR also fixes the SigNoz Cloud endpoint docs — use the regional base URL (e.g. `https://ingest.eu2.signoz.cloud`); the SDK appends `/v1/traces`.
- **Legacy bridge `CLAUDE_BINARY` support is now first-class** (#482) — the existing-but-undocumented `CLAUDE_BINARY` env var is formalized for alternate Claude CLI argv prefixes that drive `claude` interactively in `tmux` to keep swarm runs on the Max/Pro subscription credit pool after Anthropic's 2026-06-15 programmatic-credit split. Accepts a single binary, an absolute path, or a whitespace-separated command string; whitespace-split into argv tokens before the swarm appends the usual claude flags. New `parseClaudeBinary` and `resolveClaudeBinary` helpers in `src/providers/claude-adapter.ts`. Reloadable via `swarm_config` overlay (precedence: repo > agent > global > env > `claude`) so operators can flip a worker via `set-config CLAUDE_BINARY=...` without a container restart. Fail-fast `Bun.which("tmux")` check for legacy bridge binaries. Pre-seeds `~/.claude.json` (`projects[cwd].hasTrustDialogAccepted = true`) at session-create so the first-run trust dialog doesn't hang the tmux pane. User-facing guide moved to [`/docs/guides/claude-bridge-experimental`](/docs/guides/claude-bridge-experimental); engineering notes in `runbooks/harness-providers.md`.
- **`tmux` apt-installed in `Dockerfile.worker`** (#482) — ships in the worker image by default so tmux-backed Claude bridge commands work out of the box. Single apt list addition, same `RUN` block — no new layer.

### Changed
- **Context-mode nudges fire earlier and match real tool names** (#615) — local coding harness prompts now steer agents toward `ctx_execute` / `ctx_batch_execute` after every 3 qualifying external MCP calls instead of 10, and the Claude MCP server key now matches the hook guidance so the suggested `ctx_*` tools are the same names agents can actually call.
- **Runner refresh is now non-destructive on dirty repos** (#617) — when a task reuses an already-cloned repo with local changes, the runner auto-stashes that work before refreshing from `origin/<defaultBranch>` and surfaces the resulting `swarm-autostash` refs in the composed prompt so agents can restore them explicitly if needed.
- **Worker harness pins refreshed** (#610) — `Dockerfile.worker` now ships Claude Code `2.1.158`, pi-mono `0.78.0`, Codex CLI / SDK `0.135.0`, and opencode / `@opencode-ai/sdk` `1.15.13`.
- **Worker harness pins refreshed** (#583) — `Dockerfile.worker` now ships Claude Code `2.1.154`, pi-mono `0.76.0`, Codex CLI / SDK `0.135.0`, and opencode / `@opencode-ai/sdk` `1.15.12`.
- **Helm chart version sync is scripted and CI-guarded** (#578) — new `bun run sync-chart-version` and `bun run check-chart-version` commands keep `charts/agent-swarm/Chart.yaml` aligned with `package.json` and fail CI when they drift.
- **Worker image: `postgresql-client` pre-installed** (#553) — `Dockerfile.worker` now apt-installs `postgresql-client`, so `psql` is available on every lead/worker boot. Eliminates the per-session `apt-get install` cost for agents doing ad-hoc Postgres queries.
- **Docker harness bumps** (#552) — `Dockerfile.worker` ships newer `claude-code`, `pi`, `opencode`, and `codex` (0.133.0) harness versions; no compose-side changes required.
- **Slim list-endpoint payloads, add `?fields=full` opt-in** (#527) — `get-swarm`, `get-tasks`, `list-schedules`, `list-workflows` now return slim default payloads (dashboard-shape only) with an opt-in `?fields=full` query param for callers that need every column. Cuts dashboard polling bandwidth substantially on swarms with hundreds of in-flight tasks; `costData`, `progress`, large JSON blobs, and other expensive columns gate behind the opt-in.
- **DB perf: `listRecentSessions` single-pass + `getLogsByTaskId` LIMIT + UI poll 5s → 10s** (#526) — `listRecentSessions` collapsed to a single SQL pass; `getLogsByTaskId` now bounded by a LIMIT; UI session-detail polling slowed from 5s to 10s. Cuts API CPU under dashboard load.
- **DB perf: PRAGMAs + 3 indexes on `agent_tasks`** (#522) — adds the Q1 + Q2 indexes flagged by the Linear-fast-UI research run plus the recommended PRAGMA tunings. Speeds up the dashboard's frequently-queried filtered task lists (status × source × tags).
- **Scripts: relax typecheck to match runtime + descriptive diagnostics + runtime globals** (#533) — `script-upsert` typecheck previously rejected `JSON`, `Math`, `Date`, `Number`, `String`, `Error`, `Promise`, `Array<T>`, `isFinite`, `parseInt`, `parseFloat`, `encodeURIComponent`, `fetch`, `URL`, `crypto.randomUUID`, etc. even though all of those work at runtime. New `SCRIPT_RUNTIME_GLOBALS` ambient shim in `src/be/scripts/typecheck.ts` declares only the globals the eval-harness subprocess actually exposes; `lib` pinned to `lib.es2022.d.ts` (no `lib.dom.d.ts`) so DOM-only globals (`window`, `document`, `localStorage`) still reject. Diagnostics are now descriptive.
- **`pi-mono` delegates Amazon Bedrock auth to the AWS SDK** (#541) — `src/commands/provider-credentials.ts` stops hand-rolling AWS sigv4 and delegates to the AWS SDK's credential provider chain, picking up profile / env / IMDS / EKS-IRSA / SSO credentials transparently. Same change applies to Bun-compiled binaries.
- **Docs: update stale API host references to `api.desplega.agent-swarm.dev`** (#523) — `.env.example` and `DEPLOYMENT.md` referenced the legacy `api.agent-swarm.dev` host; both now point at the canonical `api.desplega.agent-swarm.dev` Fly target so copy-pasteable configs work out of the box.
- **Tool spans now implicit-close on assistant-message boundary** (#496, #497) — non-MCP and MCP tool spans previously could leak open when a tool finished without an explicit end event. The runner now closes any still-open tool span when it observes the next assistant message, ensuring spans always have a duration in SigNoz/Jaeger.
- **Context & cost tracking fixes** (#491) — multiple corrections to `peakContextPercent` and `costSource` tagging on `store-progress` and the claude-managed runner path; results in more accurate per-task token + USD attribution in the dashboard.
- **Docker harness bumps** (#489) — `Dockerfile.worker` ships newer codex / claude-code / pi-coding-agent / opencode versions; no compose-side changes required.

### Fixed
- **Skill filesystem sync now targets the swarm API origin** (#616) — remote-skill sync and auto-clone flows now use the API base URL instead of a non-API origin, making worker-side skill refreshes reliable in deployed environments.
- **Onboard dashboard auto-connect links** (#601) — the onboarding flow now builds dashboard deep-links with the SPA's required camelCase query params (`apiUrl`, `apiKey`, optional `name`), so the post-onboard "open dashboard" link connects successfully instead of silently failing on the old snake_case variant.
- **Codex spawn-budget hardening** (#581) — the Claude adapter now stages large system prompts via `--append-system-prompt-file`, and the prompt bootstrapper caps injected repo `CLAUDE.md` content so hot workers stop tripping Linux `E2BIG` / `MAX_ARG_STRLEN` spawn failures on prompt-heavy repos.
- **Codex subprocess diagnostics + pipe hygiene** (#584) — structured subprocess errors now propagate their real failure messages, non-TTY runs stop emitting cursor-restore escape codes into the JSON pipe, and fallback failures include stderr tail for postmortems.
- **Lazy provider loading for `pi` credential checks / adapter init** (#585) — workers that are not using `HARNESS_PROVIDER=pi` no longer import `@earendil-works/pi-coding-agent` at boot, avoiding module-side-effect crashes on unrelated providers.
- **Slack replies to swarm-started threads** (`1c6ea7f2`) — human replies now route correctly when the swarm posted the thread root itself, without requiring a fresh `@mention`.
- **Config env export skips invalid shell identifiers** (#573) — `docker-entrypoint.sh` now drops keys like `CF-Access-Client-Id` from `/tmp/swarm_config.env` instead of aborting the shell `source` and silently losing all later config entries.
- **Runner rate-limit cooldown parsing** (#559) — runner health detection now recognizes more qualified rate-limit messages and preserves structured cooldown timing instead of immediately reusing a credential slot that is still cooling down.
- **Claude resume-session recovery** — stale or invalid Claude resume-session IDs are now handled more reliably in the runner/resume path instead of failing the resumed task outright.
- **Jira OAuth token rotation persistence** — rotated Jira OAuth credentials now persist correctly after refresh, preventing follow-up tracker calls from regressing onto stale tokens.
- **Schedules: `update-schedule` accepts explicit `null` for `intervalMs` / `cronExpression`** (#554) — the MCP `update-schedule` tool + `PATCH /api/schedules/:id` handler rejected payloads that nulled out one timing field while setting the other (a legitimate "switch from interval to cron and back" flow). Both paths now route through a shared `mergeScheduleTiming` / `validateRecurringTiming` helper so `null` is treated as "clear this field" rather than "absent"; one of the two must still resolve to a real value after the merge. Regenerated `openapi.json`.
- **`slack-upload-file`: clearer constraint that paths resolve on the API server** (#553) — the tool description, not-found error, and source-level docstring no longer suggest that worker-side `/tmp/...` or `/workspace/personal/...` paths "work with a workspace fallback." The only volume shared between the API server and worker/lead containers is `/workspace/shared/`; everything else must be passed inline via the base64 `content` param. No behavior change on the file-resolution code path — documentation + error-message clarity only.
- **`store-progress` attachments on already-terminal tasks** (#544) — PR #542 (Phase 2a follow-up) silently dropped every attachment row when `store-progress` was called against a task already in `completed` / `failed` / `cancelled` state, because the attachment-insert was gated by the same `!isTerminal` short-circuit that prevents zombie-revival. Attachments are pointer-based + append-only with sha256 / `(kind, pointer, name)` dedup, so they don't change task state and shouldn't get caught by the zombie-revival guard. The attachment insert now runs BEFORE the terminal-status short-circuit, restoring the schema-documented behavior ("may be sent on any call — progress or completion — and accumulate across calls"). New `store-progress-attachments-handler.test.ts` covers the regression + four adjacent paths.
- **Wire Bun-compile Bedrock provider on entry points** (#539) — pi-ai loads its Bedrock provider via a dynamic `import("./amazon-bedrock.js")` that `bun build --compile` cannot resolve from the binary's virtual filesystem, so the first `bedrock-converse-stream` call from a compiled binary failed with `ResolveMessage: Cannot find module './amazon-bedrock.js' from '/$bunfs/root/agent-swarm'`. Both compiled entry points (`src/cli.tsx` for worker/lead, `src/http.ts` for API) now call `setBedrockProviderModule()` with the statically-importable `@earendil-works/pi-ai/bedrock-provider` module. Override survives `resetApiProviders()` triggered by `AgentSession.reload()` / `ModelRegistry.refresh()`. Mirrors upstream pi-mono fix `mariozechner/pi-mono#2350`.
- **Scripts: resolve `zod` during typecheck in the compiled binary** (#529) — `script-upsert` typecheck failed in compiled binaries because `zod`'s module resolution went looking for a node_modules tree that isn't present in the Bun virtual filesystem. The typecheck path now pre-resolves `zod` at build time so `import { z } from "zod"` (used by every `argsSchema` export) passes typecheck in both dev and compiled-binary modes.
- **Worker container reaps orphaned grandchildren with `tini` as PID 1** (#509) — the worker/lead container's PID 1 was the `agent-swarm` Bun process itself, which does not `waitpid(-1)`, so grandchildren spawned by harness sessions (npm, esbuild, headless chrome, next-server, ffmpeg, git) that outlived their immediate parent reparented to PID 1 and accumulated as zombies — one PID slot each — over the container's uptime. `Dockerfile.worker` now prepends `tini` so PID 1 is a real init that reaps every orphan and forwards signals to the worker. Image-level fix so it covers all deployments regardless of compose `init:` config.
- **GitHub comment & review webhook tasks now carry `requestedByUserId`** (#521) — `handleComment()` and `handlePullRequestReview()` resolved the GitHub sender into an underscore-prefixed, intentionally-unused variable and never passed it to `createTaskWithSiblingAwareness()`, so every comment- and review-sourced task had `requestedByUserId = null` even when the author was mapped in `user_external_ids`. Completes the `requestedByUserId` wiring from #500. Also fixes `handleComment()` passing a hardcoded `"issue_comment"` to `resolveGitHubSender()` for `pull_request_review_comment` events — now uses the `eventType` param so the unmapped-tracker labels the event correctly.
- **AgentMail event handling cleanup** (`ed22cc4d`) — tightens `src/agentmail/types.ts` and the corresponding handlers after the user-identity refactor.
- **Runner captures `rate_limit_event` for resilient 5h cooldown** (#508) — the Claude adapter now surfaces `rate_limit_event` payloads through `src/providers/types.ts` and `src/providers/claude-adapter.ts`; the runner records them via `src/utils/error-tracker.ts` so a single 5-hour rate-limit hit is observable across reschedules and doesn't get retried into a tighter cooldown loop. Adds `src/tests/rate-limit-event.test.ts` and extends `src/tests/error-tracker.test.ts` (CAI-1279).
- **Workflow webhook triggers honor `hmacHeader` + resolve `hmacSecret` refs** (#510) — webhook trigger config previously ignored a custom `hmacHeader` and did not resolve `${{ secrets.* }}` references for `hmacSecret`. `src/http/workflows.ts`, `src/workflows/input.ts`, and `src/workflows/triggers.ts` now read the header from trigger config (defaulting to `X-Hub-Signature-256`) and resolve secret refs before HMAC verification. Covered by `src/tests/workflow-triggers-v2.test.ts`.
- **UI: single-branch condition node edges now render in the workflow graph** (#511) — `ui/src/components/shared/workflow-node-shell.tsx` was dropping outbound edges from condition nodes that only had one branch wired. The shell now emits handles for both branches even when only one is configured, so the edge to the downstream node draws correctly in the workflow visualiser.
- **Scripts runtime resolves the eval-harness path in compiled-binary mode** (#499) — in compiled binaries `import.meta.url` resolves to `/$bunfs/` paths that spawned subprocesses cannot read. The Dockerfile now pre-builds `eval-harness.ts`, `stdlib`, and `swarm-sdk` into self-contained bundles exposed via the new `SCRIPT_RUNTIME_DIR` env var; a `TS_LIB_DIR` fallback lets the TypeScript compiler find `lib.*.d.ts` for script typecheck (fixes `Error` / `Number` / `String` constructor false positives).
- **`swarm-script` workflow node populates executor output on timeout / spawn-error** (#504) — a script step that times out or fails to spawn now records its output instead of leaving it empty.
- **`eval-harness` parses `rawArgs` defensively** (#503) — malformed or non-JSON `rawArgs` passed to a script run no longer crash the harness.
- **Resolved secrets redacted from persisted workflow step inputs** (#501) — secret values resolved into a workflow step's inputs are now scrubbed before the step input is persisted, so they don't leak into stored run history.
- **`Dockerfile.worker` pre-creates `/home/worker/.local/{bin,share,state}` as `worker`** (#483) — entrypoint also `chown -R`s `/home/worker/.local` to `worker:worker` right before `exec gosu worker`. Fixes `EACCES: permission denied, mkdir '/home/worker/.local/share'` when the Bun MCP subprocess spawns inside reviewer/codex/Bun workers, caused by root-owned `.local` directories left behind by root-level steps that obey XDG (notably `archil mount`) while `ENV HOME=/home/worker` is still active under `USER root`.
- **`pi-mono` adapter model handling** (`2650a54c`) — fixes model resolution in `src/providers/pi-mono-adapter.ts`.

## [1.79.1] - 2026-05-13

### Added
- **KV store + Pages SDK + `kv-storage` skill** (#478) — Redis-like, namespaced key/value store auto-scoped to the agent's current context (Slack thread / PR / Linear issue / agent scratchpad / page). New `kv` capability and five MCP tools (`kv-get`, `kv-set`, `kv-delete`, `kv-incr`, `kv-list`) plus public `/api/kv` HTTP routes for the Pages SDK. 2 MiB body cap, opt-in TTL via `expiresInSec`, atomic upserts/increments. Adds migration `061_kv_store.sql`. The `kv-storage` SKILL.md documents context auto-resolution rules and includes the "do NOT use for secrets / embedded knowledge / files" guardrail.
- **Pages: diff helper + PDF export + view counter** (#479) — page versions now support diff retrieval, a built-in PDF export endpoint, and a monotonic view counter (migration `062_pages_view_count.sql`). Counter surfaces in the dashboard pages listing.
- **Telemetry: `is_cloud` emitted on every event** (#476) — the telemetry initializer attaches an `is_cloud` flag derived from the runtime environment to every event so downstream pipelines can filter cloud vs self-hosted traffic without joining to a separate dimension.

### Changed
- **Slack task-tree status icons now cover every task lifecycle state** (#604) — tree messages in Slack no longer drop the icon when a node is `backlog`, `unassigned`, `offered`, `reviewing`, `paused`, or `superseded`. The renderer now accepts the full `AgentTaskStatus` union and falls back safely for unknown future states, so parent/child trees stay readable across the full lifecycle.
- **Pages public renderer CSP: allowlist `jsdelivr.net` + `unpkg.com` for `script-src`** (#480) — published HTML pages can now load CDN-hosted libraries from the two most common JS CDNs without inline-script workarounds. CSP otherwise unchanged.
- **`pi-coding-agent` migrated to `@earendil-works` scope @ 0.74.0** (#459) — `Dockerfile.worker`, provider credential plumbing, and the `harness-providers` docs page were updated to the new package name. Existing installs on the old scope continue to work; new builds pull from `@earendil-works/pi-coding-agent`.

## [1.79.0] - 2026-05-13

### Added
- **DB-backed pages — `create_page` MCP tool + `/pages` SPA route** (#472) — agents can now publish HTML or JSON pages that live in SQLite, no long-lived process needed. Adds the `pages` capability (on by default), the `create_page` tool with upsert-by-(agent, slug) semantics and snapshot-on-update versioning, and three new HTTP routes: `POST/GET/PUT/DELETE /api/pages`, `POST /api/pages/:id/launch` (HMAC-signed `page_session` cookie), and public `/p/:id` / `/p/:id.json` serving with three auth modes (`public`, `authed`, `password`). Bodies capped at 5 MiB. HTML pages get `<base target=_blank>`, Space Grotesk + Space Mono fonts, Tailwind Play CDN, swarm-themed CSS variables, and a `window.swarmSdk` singleton injected via `BROWSER_SDK_JS`. JSON pages render through `@json-render/react` with a swarm-specific component catalog (Container/Card/Heading/Text/Button/Metric/Alert) and two action handlers (`swarm.sdk`, `swarm.call`). New `system.agent.share_urls` prompt template documents `MCP_BASE_URL` / `APP_URL` / `SWARM_URL` / `AGENT_FS_LIVE_URL` for share-link generation.
- **Domain-grouped `window.SwarmSDK`** (#472) — replaces the previous flat 9-method surface with seven explicit domain modules (`tasks`, `agents`, `events`, `memory`, `repos`, `schedules`, `approvalRequests`), each mapping 1:1 to a `/api/*` REST section. Calls route through the cookie-gated `/@swarm/api/*` proxy so no client-side token handling is needed. Mirrored in the SPA at `ui/src/lib/swarm-sdk.ts` for the JSON renderer's `swarm.sdk` action. Removed (not part of curated v1): `postMessage`, `readMessages`, `listServices`, `slackReply`.
- **`pages` skill (`plugin/skills/pages/`)** (#472) — full agent-facing guide covering page lifecycle, the seven SDK domains with HTTP-path mapping, share-URL patterns, and copy-pasteable signature blocks.

### Changed
- **UI: Pages surface feature-gated behind API ≥ 1.79.0** (#473) — sidebar entry, command-menu, and `/pages` / `/pages/:id` routes consult a generalized `useFeatureGate` lookup. Older API servers stop seeing the Pages nav entry and get a clean `<UpgradeRequired />` screen on deep links. Hooks-order preserved by moving the gate's early-return after all `useMemo` / `useCallback` declarations.

## [1.78.1] - 2026-05-12

### Fixed
- **`agent-swarm artifact list` / `artifact stop` handles `{services:[]}` envelope** (#469) — `/api/services` returns `{ services: [...] }`, but both commands cast the JSON as a bare `Array`. `artifact list` crashed loudly with `TypeError: services.filter is not a function`, and `artifact stop` silently no-op'd the registry-unregister (try/catch swallowed it), leaving stale DB rows. Both call sites now extract `body.services ?? []`. New `artifact-commands.test.ts` mocks `globalThis.fetch` and asserts `{services:[…]}`, `{services:[]}`, and `{}` shapes all parse without throwing. Existing `artifact-sdk.test.ts` mocks updated — they were encoding the bug. Follow-up flagged: `artifact stop <name>` runs `pm2 delete artifact-<name>` even for nohup/non-PM2 processes, which fails silently.
- **Skill approval flow passes `scope` through `skill-update`** (#468) — the harness's skill-update approval handler was dropping the `scope` parameter, so approvals always wrote to agent scope regardless of the requester's intent.

### Changed
- **`artifacts` skill — rename `skill.md` → `SKILL.md`, add YAML frontmatter** (#469) — Claude Code's skill scanner watches the uppercase filename; the lowercase variant was invisible to the harness. Frontmatter bakes in the actual user phrasings ("create an artifact for X", "host this for me", "make me a tunneled URL", "give me a live link", ...) so the skill surfaces reliably. Every CLI example now uses the correct `agent-swarm artifact <subcommand>` form. New "Auth & URL Pattern" + "Running it as a daemon" sections (nohup + PM2 recipes) plus an explicit callout that `artifact stop` currently only kills PM2-started processes.
- **Markdown-rendered task views in the dashboard** (cf261b16) — adds `MarkdownView` + `CollapsibleDescription` components; `tasks-table` and `tasks/[id]` pages now render output / failure / description as Markdown. Sharper error tracker — `error-tracker.ts` gets richer context capture (covered by 30 new tests).

## [1.78.0] - 2026-05-12

### Added
- **Multi-arch Docker image publishing — `linux/amd64` + `linux/arm64`** (#437) — `docker-and-deploy.yml` workflow now publishes both architectures for `ghcr.io/desplega-ai/agent-swarm` and `ghcr.io/desplega-ai/agent-swarm-worker`. Bumps `Dockerfile.worker` accordingly. Same tags (`v<version>`, `latest`, `sha-<commit>`) as before; pulls on Apple Silicon and Linux ARM nodes no longer go through QEMU emulation.

### Changed
- **`src/x402/` marked alpha / opt-in** (#467) — the x402 payments module remains in-tree but documentation clarifies it is alpha and disabled by default; production deployments should keep it gated.
- **npm dependency bumps across 3 directories — 13 updates** (#464) — routine `dependabot` group bump for the npm_and_yarn group. No public API impact.

### Fixed
- **Workflow script nodes mark themselves failed on non-zero exit** (#462) — previously a script-node exec that returned non-zero status would still resolve as `completed`, silently passing failure downstream. The node now propagates the exit code as a workflow-node failure so dependent nodes don't run on a broken upstream.
- **`pi` provider: anthropic shortnames re-route through OpenRouter when only `OPENROUTER_API_KEY` is set** (#458) — operators running pi-only with OpenRouter credentials no longer get `Provider not configured` errors when a task requests an anthropic shortname (`opus`, `sonnet`, `haiku`). The pi adapter's model resolver now consults the configured credential pool before short-circuiting to anthropic-direct.
- **CI flake fixes** (4c5b4cb5) — stabilization of intermittently-failing tests; no production behavior change.

## [1.77.3] - 2026-05-12

### Fixed
- **Codex adapter rate-limit handling** (b5023b08) — adapter now backs off cleanly on Codex rate-limit errors instead of bubbling them up as task failures.

## [1.77.2] - 2026-05-12

### Added
- **Worker reports `latest_model` to the API** (175c579d) — `buildLatestModelReport` + `reportLatestModel` (`src/commands/provider-credentials.ts`) post the worker's effective model to `PUT /api/agents/{id}/credential-status` along with provenance (`task` / `agent_config` / `custom` / `adapter_default`). Surfaces in the dashboard so operators can see which model a worker is actually running per task.

## [1.77.1] - 2026-05-12

### Changed
- **Pretty-printed runner progress for `pi` and `codex` harnesses** (55e3b1ea) — runner now emits compact, human-readable progress lines for tool-call events from non-Claude harnesses instead of raw JSON.

## [1.77.0] - 2026-05-12

### Added
- **Live env reload from `swarm_config`** (314168b4) — runner re-reads `MODEL_OVERRIDE` and `AGENT_FS_SHARED_ORG_ID` from `swarm_config` on every poll tick and applies them to `process.env` mid-flight. Other env keys (boot identity, credential-pool members, paired-state values, OS-level vars) are intentionally **not** reloadable — see the `RELOADABLE_ENV_KEYS` list in `src/commands/runner.ts` for the rationale per category.
- **Provider can flip mid-credential-wait** (`src/commands/credential-wait.ts`) — `awaitCredentials` now accepts an optional `getProvider()` callback that is re-read on every tick. An operator flipping `HARNESS_PROVIDER` in `swarm_config` while a worker is parked in `waiting_for_credentials` now actually pivots the predicate, no container restart needed.

### Changed
- **`Dockerfile.worker` size optimization** (314168b4) — eliminated the multi-GB `chown -R worker:worker /home/worker` layer that was duplicating the entire `$HOME` tree. Root-side installs (`npm install`, `qa-use install-deps`, `playwright install`) now run with `HOME=/root` + `NPM_CONFIG_CACHE=/tmp/npm-cache` + `PLAYWRIGHT_BROWSERS_PATH=/opt/playwright` overrides inline, so caches never land in `/home/worker`. Adds extensive npm `overrides` for transitive bloaters (`chromadb`, `chromadb-default-embed`, `@xenova/transformers`, `tree-sitter-wasms`, `web-tree-sitter`, `cohere-ai`, `voyageai`, `ollama`) — all stubbed via `npm:empty-npm-package@1.0.0`. Bumps `@desplega.ai/qa-use` 2.17.0 → 2.18.0 and `@desplega.ai/agent-fs` 0.5.1 → 0.5.3. Full rationale in [`runbooks/docker-images.md`](./runbooks/docker-images.md).
- **opencode plugin: vendored `lib/` helpers + Dockerfile COPY** (#460) — opencode's plugin loader runs inside its own bundled Bun runtime which only exposes `@opencode-ai/{plugin,sdk}`. Session-summary helpers (`opencode-auth.ts`, `summarize.ts`) are now vendored under `plugin/opencode-plugins/lib/` and copied into `/home/worker/.config/opencode/plugins/lib/` by `Dockerfile.worker` so the plugin's relative imports resolve.

### Fixed
- **Session summarization across worker harness providers (claude, pi, opencode, codex)** (#460) — extracts a single shared `internal-ai` abstraction (`src/utils/internal-ai/`) for structured-output LLM calls, with a credential resolver that handles `OPENROUTER_API_KEY` → `ANTHROPIC_API_KEY` → `OPENAI_API_KEY` → Codex OAuth → `CLAUDE_CODE_OAUTH_TOKEN` precedence. All four worker harnesses now use it for end-of-session summarization:
  - **claude** (`src/hooks/hook.ts`) — Stop hook now goes through `summarizeSession` from `internal-ai` instead of the OpenRouter-only `runMemoryRater`. Pro/Max OAuth users with no OpenRouter key keep working via the `claude -p --json-schema` fallback. The wrapper now passes `--json-schema` AND appends the schema inline to the user prompt, with a tolerant `stripJsonFences` parser (defense-in-depth) — fixes the earlier silent failure where `JSON.parse("No significant learnings.")` always threw and dropped every summary. `claude-adapter` mirrors `CLAUDE_CODE_OAUTH_TOKEN` to `AGENT_SWARM_CLAUDE_OAUTH_TOKEN` to survive Claude CLI's hook env-stripping.
  - **pi** (`src/providers/pi-mono-extension.ts`) — migrated off the previous direct-rater path onto the shared wrapper, with explicit DI for testability.
  - **opencode** (`plugin/opencode-plugins/agent-swarm.ts`) — replaced the dead `claude -p` shellout (which always ran with `sessionFile=undefined` in production) with an SDK-sourced transcript fetched at `session.idle` time, flattened to text + completed tool calls only. Plugin uses a new opencode-specific credential resolver that reads `~/.local/share/opencode/auth.json` (ApiAuth / WellKnownAuth / anthropic OAuth with refresh + persist) plus env vars.
  - **codex** (`src/providers/codex-adapter.ts`) — codex now buffers its transcript and runs the same shared session-summary call at session end.

### Removed
- **`--ai-loop` CLI flag** (`src/cli.tsx`) — removed from `worker` and `lead` commands. The legacy AI-based polling mode it gated has been the default for some time; the flag was a no-op carry-over.

## [1.76.0] - 2026-05-10

### Added
- **Sessions UI + new tables/endpoints — Phases 1–3 + Sessions experience** (#455) — full session-as-first-class-citizen rework of the dashboard backed by four new HTTP routes and three new migrations.
  - **Phase 1 — source enum cleanup + `requestedByUserId` + 1.76.0 bump**: migration `056_drop_agent_tasks_source_check.sql` (table-rebuild) drops the `agent_tasks.source` SQL CHECK constraint in favor of Zod `AgentTaskSourceSchema` validation in `src/http/tasks.ts`. Preserves the `requestedByUserId → users(id)` FK and post-043 provider/providerMeta columns. Migration-runner regression test flipped from CHECK-throws to Zod-rejects (HTTP 400). `openapi.json` + `docs-site/content/docs/api-reference/**` regenerated for the bump.
  - **Phase 2 — new tables + endpoints**: migrations `057_inbox_item_state.sql` and `058_task_templates.sql` (with v2-aware `kind`/`payload` polymorphism + 5 seed rows). New Zod schemas in `src/types.ts`: `InboxItemTypeSchema`, `InboxItemStatusSchema`, `InboxItemStateSchema`, `TaskTemplateSchema`. New DB helpers: `listInboxState`, `upsertInboxState`, `listTaskTemplates`, `getRootTaskChain` (recursive CTE), `listRecentSessions`. `getAllTasks` now accepts `string | string[]` status (CSV-friendly) + `createdAfter` ISO filter.
    Four new HTTP route files via the `route()` factory (auto-registered in OpenAPI):
    - `src/http/users.ts` → `GET / POST / PUT /api/users` (3 endpoints)
    - `src/http/sessions.ts` → `GET /api/sessions`, `GET /api/sessions/{rootTaskId}` (2 endpoints)
    - `src/http/inbox-state.ts` → `GET, PATCH /api/inbox-state` (2 endpoints)
    - `src/http/task-templates.ts` → `GET /api/task-templates` (kind + query + category filters)
    Existing `POST /api/tasks` is now tolerant of unknown `requestedByUserId` (coerces to `NULL` + warn instead of FK 500). `GET /api/tasks` accepts CSV `status` and `createdAfter` filters.
  - **Phase 3 — identity boot gate + `parentTaskId` / `requestedByUserId` plumbing**: composer follow-ups now route correctly via the lead by default for any task without an explicit `agentId` (drops the `!parentTaskId` guard). UI composer follow-ups are no longer left unassigned.
  - **Sessions UI**: brand-new `/sessions` route with `SessionsShell`, `SessionTimeline`, collapsible `ParallelGroup`, `TaskCard` (passive — opens `TaskDetailSheet` via Maximize2 button), `<OutcomeBlock>` with copy-to-clipboard, Markdown-rendered failure / output sections (via `<Streamdown>`), session timeline showing the actual requesting user name resolved from `useUsers` cache, "Session start" badge, and an Eye-off toggle to hide system tasks (default hidden, count surfaced in tooltip, persisted under `agent-swarm-sessions-show-system`). Session detail page at `/sessions/[rootTaskId]`.
- **`HARNESS_PROVIDER` overridable via `swarm_config` (live reconcile)** (#455) — workers now resolve their effective harness from `swarm_config` (repo > agent > global) overlaid on `process.env`, defaulting to `"claude"`. Poll loop re-fetches every ~10s and swaps the adapter live (with `basePrompt` rebuild) when the resolved value changes — operators flip a worker's provider from the dashboard without restarting. Symmetric to `MODEL_OVERRIDE` precedence. `PATCH /api/agents/{id}/harness-provider` now mirrors its value into a `swarm_config` row at `scope=agent`. New `validateConfigValue` guard rejects invalid `HARNESS_PROVIDER` values at write time (HTTP 400 + MCP error). `docker-entrypoint.sh` skips `HARNESS_PROVIDER` when baking config to env (so a deleted `swarm_config` row isn't shadowed by a stale env value). 17 new tests in `harness-provider-resolution.test.ts` + PATCH side-effect coverage; E2E in docker covers boot default → PUT swarm_config → PATCH route → DELETE fallback to env.
- **Cloud personalization & adaptive home — phases 1–4** (#452) — agent-swarm now feels like *your* deployment from the moment a user opens it.
  - **Phase 1 + 1.5 + 1.6** — `GET /status` (identity + 7 setup milestones + activity + agent_fs), `POST /status/test-connection` for live harness verification, new `HomePage` at `/` (legacy `DashboardPage` demoted to `/dashboard`), per-agent `harness_provider` column (migration 054), iteration & polish (sidebar branding, OAuth-aware credential validation, harness column on `/agents`, demo seed script, [Personalization & Status guide](docs-site/.../guides/personalization.mdx)).
  - **Phase 2** — additive `health` rollup on `/status`, `StatusContext` that dedupes fetches, `AppHeader` health badge polling every 30s with Page Visibility pause, cloud-aware Docs/Support/Billing menu items in the swarm switcher, subtle self-host marketing footer.
  - **Phase 3** — `template-recommendations.ts` maps detected integrations to starter templates (`slack+github` → `pr-triage`, `linear+github` → `issue-to-pr`, `jira` → `bug-intake`, fallback → `hello-world`). Empty states on `/templates`, `/tasks`, `/workflows` plus a "First steps" card on home. Four template stubs land under `templates/official/`.
  - **Phase 4** — `useDismissibleCard` hook namespaced by `apiUrl` (storage key `swarm:v1:${apiUrl}:${cardKey}`), welcome card on home, per-milestone collapse, and tour-completion full-section collapse once the four MVP milestones have each been verified at least once.
  - New cloud envs: `SWARM_CLOUD`, `SWARM_ORG_NAME`, `SWARM_ORG_LOGO_URL`, `SWARM_BRAND_COLOR`, `SWARM_MARKETING_URL`, `SWARM_HIDE_CLOUD_PROMO`, `SWARM_VERIFY_TTL_MS`. Worker-side `HARNESS_PROVIDER` is now reported on register and drives the harness milestone.

### Changed
- **Follow-up task control + resume path cleanup** (#587, #593, #594) — `send-task` and workflow `agent-task` nodes now accept `followUpConfig` so long-running flows can disable or customize the lead follow-up created on child completion/failure. The old provider-native resume path is deprecated in favor of the DB-backed context preamble, and pause/resume now supersedes the current task with an explicit follow-up instead of trying to stitch the provider session back together.
- **Worker image pins** (#590, #598) — `Dockerfile.worker` now pins Claude Code `2.1.156` and sets `DISABLE_AUTOUPDATER=1` so hot workers stay on the tested CLI version instead of self-updating under load.
- **Docker worker global tools** — `Dockerfile.worker` now ships `@desplega.ai/qa-use` 2.19.0 and `@desplega.ai/agent-fs` 0.7.2 out of the box, keeping the default worker image aligned with the current QA/browser-automation and agent-fs CLI surfaces.
- **Slack manifest scopes trimmed for App Directory submission** (#454) — drops 4 redundant bot scopes (`chat:write.public`, `mpim:read` / `mpim:history` / `mpim:write`) and the matching `message.mpim` event. Group-DM support isn't used by any handler in `src/slack/`, and reviewers prefer explicit bot invites over `chat:write.public`. Also flips `token_rotation_enabled` to `true` (marketplace requirement). Socket mode preserved — HTTP migration is a separate PR.
- **Memory rater — Stop-hook summarizer swapped to OpenRouter SDK** (#450) — the sub-`claude` CLI piggyback path silently produced "Not logged in · Please run /login" rows after the 2026-05-05 `CLAUDE_CODE_VERSION` bump (2.1.112 → 2.1.126) stopped propagating `CLAUDE_CODE_OAUTH_TOKEN` to hook subprocesses (0 LLM rater rows ever, 417 garbage session-summary rows over 2 days). Replaced with a Vercel AI SDK `generateObject` call against OpenRouter — schema-validated `{summary, ratings}` output, no manual envelope/fence parsing. Default model: `google/gemini-3-flash-preview` (Gemini 3 Flash via OpenRouter — materially cheaper than Haiku 4.5: $0.5/M input + $3/M completion vs $1/M + $5/M). Override via `MEMORY_RATER_LLM_MODEL`. **No-op when `OPENROUTER_API_KEY` is unset** — self-hosters / OSS users skip session summary + LLM ratings entirely rather than falling back to the broken claude path. Drops 251 LOC of dead JSON-fence parsing code (`parseSummaryWithRatings`, `extractSummaryFromClaudeStdout`, `tryParseLooseJson`).
- **Worker self-reports `cred_status`** (b89d6a06) — credentials adapter import removed from the API bundle; the worker reports its credential status directly via `PUT /api/agents/{id}/credential-status` instead of having the API duplicate provider-specific resolution logic. Reduces API bundle size and keeps provider knowledge worker-side.
- **Status: harness milestone is fleet-derived** (6561b6cb) — `GET /status` no longer reads `process.env.HARNESS_PROVIDER` on the API process (a worker-side env var). Instead it derives the milestone from the registered worker fleet — surfaces a clear "No workers registered with `HARNESS_PROVIDER=…`" hint when the live-test target has no agents.

### Fixed
- **Scheduled-task completion memory gating** (#597) — automatic / recurring tasks now persist task-completion memories only when they explicitly call `store-progress(..., persistMemory: true)`, preventing daily or heartbeat no-op runs from flooding the memory index by default.
- **OAuth refresh-token persistence and access-token reads** — refresh paths now serialize and compare-and-swap rotating OAuth tokens before persisting replacements, preventing stale refresh-token reuse and keeping `get-oauth-access-token` / tracker status reads aligned with the authoritative DB row.
- **MCP task-tool content for text-only harnesses** — `get-task-details`, `get-tasks`, `task-action`, `cancel-task`, and `send-task` now mirror their structured payloads into text content as JSON, so providers that only inspect `content` still see the machine-readable result shape.
- **`pi-mono` completion output + lead follow-ups** — the adapter now captures the last assistant message as fallback task output, and the worker-completion follow-up path is shared between `store-progress` and direct task-finish flows so the lead consistently receives completion/failure follow-ups.
- **Memory rater dedupes scheduled-task self-similar memories** (#451) — scheduled tasks fire byte-identical `task.task` text every run, and task-completion memories are named `Task: ${task.task.slice(0, 80)}`. The previous LLM rater scored 5+ near-clones at +1.0 each in one cron pass, inflating `alpha` 5x in a single session. New `dedupeRetrievalsForRater` in the Stop hook keeps the freshest occurrence per memory name. Includes regression tests (5 cron clones + 1 distinct → 2 rows).
- **Codex creds: `~/.codex/auth.json` is a valid live-test bypass** (8d06bc53) — the harness milestone live-test now treats the on-disk Codex auth file as a successful credential bypass, matching the documented Codex provider precedence (OAuth file > API key).
- **Memory rater Stop-hook regression chain** (#444, #445, #447) — the LLM piggyback rater introduced in #429 had been silent in production since deploy. Three follow-ups landed the fix:
  - **#444** — gate-trace logging in the Stop hook to expose which precondition was failing
  - **#445** — pass `taskId` via `AGENT_SWARM_TASK_ID` (and `AGENT_SWARM_AGENT_ID`) env vars instead of relying on the on-disk `TASK_FILE`. The file disappeared mid-session in production, so `Bun.file().text()` threw ENOENT; the catch swallowed it and `taskId` stayed undefined, which short-circuited `fetchRetrievalsForTask`
  - **#447** — tolerant JSON parser (`tryParseLooseJson`) for Haiku output that occasionally wrapped the inner `result` in ` ```json ` fences or prefixed it with a short prose preamble. Strict `JSON.parse` rejected those shapes; the new helper strips fences and falls back to first-`{` / last-`}` slicing. The summarizer prompt also got an explicit no-fences / no-preamble directive as defense-in-depth. Includes regression tests for both `parseSummaryWithRatings` and `extractSummaryFromClaudeStdout`

### Changed
- **`Dockerfile.worker`** — bumped `CODEX_VERSION` from 0.125.0 to 0.128.0; matching `@openai/codex-sdk` bump from `^0.125.0` to `^0.128.0` in `package.json` (#442)
- **`Dockerfile.worker`** — `@desplega.ai/qa-use` bumped to 2.17.0 to dodge a `workspace:*` resolution failure in 2.15.3 that broke uncached Docker Build CI; pinned `@huggingface/hub` to 2.11.0 via npm overrides to work around `@huggingface/xetchunk-wasm@0.0.4` shipping unpublished `workspace:*` siblings. Switched the global-tool install pattern from `npm install -g` to staging-dir install + symlink-to-`/usr/local/bin` so the override applies (#447)

## [1.75.0] - 2026-05-06

### Added
- **Memory rater v1.5 — completion (steps 4–7)**:
  - **Step 4 (#429)** — `LlmRater` (`src/be/memory/raters/llm.ts`) that piggybacks on the existing Stop-hook session-summary Haiku call. When `MEMORY_LLM_RATER_ENABLED=true` the summarizer prompt is augmented to also rate retrieved memories `useful: true | false`; ratings are POSTed to `/api/memory/rate` with `source: "llm"`. Zero extra LLM round-trips on the worker hot path
  - **Step 5 (#428)** — `memory_rate` MCP tool. Agents can record explicit usefulness ratings on a retrieved memory in their current task (`useful`, optional short `note`, optional `referencesSource` external pointer). Spam-guarded by the `memory_retrieval` row produced when the memory was surfaced; out-of-task calls are rejected. Wired through the worker `ExplicitSelfRatingRater` and surfaced in the runner-injected memory recall prompt (`src/prompts/memories.ts`)
  - **Step 6 (#436)** — `referencesSource` edges. The optional free-form `<source>:<identifier>` field on `memory_rate` (e.g. `github:owner/repo#N`, `linear:KEY-N`, `customer:<slug>`, `slack:<channel>:<ts>`) creates/updates an edge from the rated memory to the external artifact it cites. Sanitized for NUL bytes and control characters
  - **Step 7 (#440)** — v1.5 capstone: docs + business-use flow instrumentation + cross-cutting end-to-end tests covering the implicit-citation, llm, and explicit-self rater paths. `MCP.md` regenerated to surface the new `memory_rate` tool entry
- **Worker credential safe-loop** (#441) — workers no longer crash-loop when harness credentials are missing. The TypeScript-level `awaitCredentials` (`src/commands/credential-wait.ts`) replaces the bash-level fail-fast in `docker-entrypoint.sh`. The container always boots, calls `join-swarm`, and parks in a `waiting_for_credentials` agent status while polling `swarm_config` for the missing variables. Status is reported via `PUT /api/agents/{id}/credential-status`; the dispatcher's `getIdleWorkersWithCapacity` predicate already excludes non-`idle` workers, so blocked agents are routed around without any extra condition. Self-heals as soon as the credential lands — no container restart required. The single hard exit retained is `API_KEY` (without it the worker can't talk to the API at all)

### Changed
- **`new-ui` directory renamed to `ui`** (a2e86719) — README, configs, and CI workflows updated to reference the canonical `ui/` path. Standalone landing site removed (60bb0ea8) in favor of the rewritten `agent-swarm.dev` (#438)
- **`new-ui` design system migration** (#439) — tokens, primitives, and composition layer for the dashboard. Lays groundwork for shared-component reuse across the dashboard, templates UI, and docs site
- **Landing v2 — Coordination Intelligence rewrite of `agent-swarm.dev`** (#438)

### Fixed
- **Thin meta descriptions across landing & docs pages** (#433) — automated SEO pass expanded short/missing meta descriptions to improve search snippets

## [1.74.4] - 2026-05-06

### Added
- **Workflow `wait` executor** (#420) — pause a run for a fixed duration (`mode: "time"`, `durationMs` in 1ms..1y) or until a `workflowEventBus` event satisfies an optional payload filter (`mode: "event"`, `eventName` + `filter` + `scope: run|global` + optional `timeoutMs` routing to the `timeout` port). Time mode and event-mode timeouts wake via the `wait-poller`; event matches resume via the workflow event bus. Brings the built-in executor count to 10
- **Workflow `triggerSchema` end-to-end authoring** (#423) — workflows can attach an optional JSON Schema to validate `triggerData` across every entry path (manual `/trigger`, webhooks, schedules, `trigger-workflow` MCP). Mismatched payloads are rejected with HTTP 400 (or MCP error) **before** a run is created. New / updated MCP tools: `create-workflow`, `update-workflow`, `patch-workflow` (and `trigger-workflow`'s validator surface). HTTP `POST` / `PUT` / `PATCH /api/workflows/{id}` accept `triggerSchema` (and `null` on `PUT`/`PATCH` to clear). Failure responses echo the active schema so callers can self-correct. Validator subset is deliberate: `type`, `required`, `properties`, `enum`, `const`, `items`; other keywords (`oneOf`, `anyOf`, `$ref`, `pattern`, `format`, …) are silently ignored. Frontend editor + tester in `new-ui/`
- **Linear: workflow-state gate + `swarm-ready` label override** (#395) — Linear webhooks now only trigger swarm tasks for issues whose `WorkflowState.type` is in the configured allowlist (default: `unstarted, started, completed, canceled` — i.e. everything except `triage` and `backlog`). A configurable label (default `swarm-ready`, override via `LINEAR_SWARM_READY_LABEL`) bypasses the gate so users can pre-stage backlog issues. Skipped assignments leave a comment on the AgentSession explaining how to retry
- **Memory rater foundations (steps 1–3 of v1.5)** (#425, #426, #427):
  - Step 1 (#425): `memory_rating` schema, `MemoryRater` spine, and a `NoopRater` reranker as a typed seam for future raters
  - Step 2 (#426): retrieval bridge (`memory_retrieval` rows) + `ImplicitCitationRater` so citations in agent output map back to the memories that were retrieved into the prompt
  - Step 3 (#427): `POST /api/memory/rate` (Zod-validated `RatingEvent[]`, max 50, source ∈ `llm, explicit-self`, R6 spam-guard requires a matching `memory_retrieval` row for `explicit-self`, 409 on partial-unique-index dup) and `GET /api/memory/retrievals` (joins `memory_retrieval × agent_memory`, scoped by `X-Agent-ID`, ORDER BY `retrievedAt` DESC, LIMIT 50, 500-char content snippet). OpenAPI + `docs-site/content/docs/api-reference/memory.mdx` regenerated

### Changed
- **Workflows concept doc + runbook** updated for `wait` (10 executors) and `triggerSchema` (`docs-site/content/docs/(documentation)/concepts/workflows.mdx`)
- **`.mcp.json` precedence fix for multi-root workspaces** (a2963f2b) — multi-root MCP config resolution now picks the right manifest

### Fixed
- **Codex provider: prefer OAuth over API key** (`v1.74.4`, c92df43b) — Codex harness now selects the ChatGPT OAuth credential when both an OAuth token and an API key are present, matching the documented precedence
- **Trackers: ensure tokens are refreshed** (4dcdfd96) — `tracker-status` MCP tool and surrounding integration paths now refresh tracker OAuth tokens before issuing API calls instead of failing on stale tokens

## [1.74.1] - 2026-05-05

### Changed
- Regenerated `openapi.json` and `docs-site/content/docs/api-reference/**` to embed the bumped `package.json` version (no functional API changes)

## [1.74.0] - 2026-05-05

### Added
- **Per-task `outputSchema` support documented across harness providers** (#6faabc9d). `docs-site/content/docs/(documentation)/guides/harness-providers.mdx` and `runbooks/harness-providers.md` now carry a supported-providers table for `outputSchema` enforcement: `claude`, `claude-managed`, `codex`, `opencode`, `pi` enforce the schema via the `store-progress` MCP tool; `devin` only enforces when `HAS_MCP=true`, and the runner now carries an explicit NOTE in `ensureTaskFinished` (`src/commands/runner.ts:551`) that default-mode Devin's `providerOutput` is **not** validated against `task.outputSchema` and is stored as-is. Callers should not assume `JSON.parse(task.output)` will succeed when the task ran on default-mode Devin
- **Marketplace plugin pin** — Claude marketplace plugin install in `Dockerfile.worker` now pins `desplega-ai/ai-toolbox@cc-desplega-2.0.0` (was floating)

### Changed
- **Bumped pinned harness CLIs in `Dockerfile.worker`**:
  - `CLAUDE_CODE_VERSION` 2.1.112 → 2.1.126
  - `PI_CODING_AGENT_VERSION` 0.67.2 → 0.73.0
  - `CODEX_VERSION` 0.118.0 → 0.125.0
- **Bumped global npm tooling in `Dockerfile.worker`**:
  - `@desplega.ai/qa-use` 2.14.0 → 2.15.3
  - `@desplega.ai/agent-fs` 0.4.0 → 0.5.1
- **Bumped pinned dependencies in `package.json`**:
  - `@anthropic-ai/sdk` `latest` → `^0.93.0`
  - `@mariozechner/pi-agent-core` / `pi-ai` / `pi-coding-agent` ^0.67.2 → ^0.73.0
  - `@openai/codex-sdk` ^0.118.0 → ^0.125.0
- **`pi-mono` adapter now passes `cwd` and `agentDir` to `DefaultResourceLoader`** (`src/providers/pi-mono-adapter.ts`) — uses the new `getAgentDir()` export from `@mariozechner/pi-coding-agent` so the resource loader resolves task-local paths correctly. Adapter switched from `@sinclair/typebox` to the bare `typebox` re-export to track the upstream pi-mono package's bundled types

## [1.73.5] - 2026-05-04

### Added
- **opencode harness provider foundations** — `HARNESS_PROVIDER=opencode` is now wired into `createProviderAdapter` (#399, #400, #403, #412). Rolling out across DES-295 → DES-304:
  - **DES-295** (#399): `ProviderNameSchema` adds `"opencode"`; new `CostData.provider` discriminator (`"claude" | "codex" | "pi" | "opencode"`) so the API can route Codex's pricing-table recompute vs. trust the harness-reported `totalCostUsd`. Migration `048_agent_provider.sql` adds an `agents.provider` column for per-agent provider pinning. `openapi.json` regenerated
  - **DES-296** (#400): `fetchInstalledMcpServers` extracted from `claude-adapter.ts` into shared `src/utils/mcp-server-fetcher.ts` so non-claude adapters (opencode, future ones) can reuse the swarm-MCP install discovery
  - **DES-297** (#412): `validateOpencodeCredentials(env)` in `src/utils/credentials.ts` checks `OPENROUTER_API_KEY` → `ANTHROPIC_API_KEY` → `OPENAI_API_KEY` → `~/.local/share/opencode/auth.json` in priority order and fail-fasts at boot when none are present. `PROVIDER_CREDENTIAL_VARS` map now includes `opencode: ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]` so a worker pinned to opencode doesn't stamp unrelated credentials onto its task records
  - **DES-299** (#403): `OpencodeAdapter` + `OpencodeSession` now spin up an in-process `@opencode-ai/sdk` server, subscribe to its SSE event stream, map events to the swarm's `ProviderEvent` union, accumulate per-`AssistantMessage` cost into `CostData`, and persist every event as a `raw_log` row through `scrubSecrets`. Idempotent `abort()` closes the server cleanly
  - **DES-300** (#413): Per-task agent file for opencode plus environment isolation via `OPENCODE_CONFIG` and `OPENCODE_DATA_HOME` so concurrent opencode tasks no longer share config/state (`src/providers/opencode-adapter.ts`, tests in `src/tests/opencode-adapter.test.ts`). Supersedes the auto-closed #405 after the parent `feat/des-294-des-299` branch was deleted on #403's merge — content unchanged, only the base branch was retargeted
  - **DES-301** (#406): Self-contained opencode plugin at `plugin/opencode-plugins/agent-swarm.ts` (~290 LOC) ports every swarm hook behavior — `tool.execute.before` does the cancellation poll + ScheduleWakeup polling-block check, `tool.execute.after` heartbeats `/api/agents/<id>/heartbeat`, `experimental.chat.system.transform` injects the lead concurrent-tasks context, `experimental.session.compacting` re-injects the task goal (PreCompact parity), `event:file.edited` syncs SOUL/IDENTITY/TOOLS/CLAUDE.md and auto-indexes `/memory/` writes, `event:session.idle` does the final identity sync + session summary + `/api/sessions/<id>/close`. `OpencodeAdapter` now resolves the plugin absolute path via `import.meta.dir`, attaches it via the per-task config, and sets `SWARM_API_URL` / `SWARM_API_KEY` / `SWARM_AGENT_ID` / `SWARM_TASK_ID` / `SWARM_IS_LEAD` env vars for the spawned process (restored in `finally` to prevent cross-task contamination). `@opencode-ai/plugin@1.14.30` added as devDependency for the `Plugin` type
  - **DES-302** (#407): `Dockerfile.worker` installs the opencode CLI (`ARG OPENCODE_VERSION` + curl installer) and SDK (`ARG OPENCODE_SDK_VERSION` + `npm install -g @opencode-ai/sdk`), and copies `plugin/opencode-plugins/agent-swarm.ts` into the image at `/home/worker/.config/opencode/plugins/`. `docker-entrypoint.sh` gains an `elif HARNESS_PROVIDER=opencode` branch in the credential validation block (one of `OPENROUTER_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `~/.local/share/opencode/auth.json` must be present) and in the binary-check section. `docker-compose.example.yml` ships a commented `worker-opencode` service block as a starting point
  - **DES-303** (#409): Added `## Opencode` section, provider-comparison-table column, adapter-dispatch block, and Docker config example to `docs-site/.../guides/harness-configuration.mdx`. `docs-site/.../reference/environment-variables.mdx` adds `opencode` to the `HARNESS_PROVIDER` allowed-values plus a credentials sub-table (OPENROUTER primary, ANTHROPIC, OPENAI, `auth.json` fallback). `runbooks/harness-providers.md` gains a supported-providers summary table that includes opencode
  - **DES-304** (#410): `scripts/e2e-docker-opencode.ts` — focused end-to-end Docker smoke for the opencode harness. `basic` builds the worker image, runs an `HARNESS_PROVIDER=opencode` container, posts a write-file task, asserts `unassigned → in_progress → completed`, the resulting `/workspace/hello.txt` content, and `tasks.provider = 'opencode'`. `isolation` runs two concurrent containers and verifies independent completion plus per-task `OPENCODE_DATA_HOME` isolation. CLI flags: `--test basic|isolation`, `--skip-build`, `MODEL_OVERRIDE=…`
- **[Receipts](/docs/receipts) section in docs-site with a [Ralph Loop](/docs/receipts/workflows/ralph-loop) workflow recipe** (#411). Public JSON workflow definition at `docs-site/public/receipts/workflows/ralph-loop.json` so it can be imported via the templates flow

### Changed
- README "Multi-provider" line + docs-site Harness Configuration / Harness Providers / Environment Variables / Overview pages now list `opencode` alongside the existing five providers
- SEO-tuned descriptions on top architecture pages — overview, agents, memory (#408)
- **`db-query` MCP tool no longer lead-only** (#415) — drops the `callerAgent.isLead` gate so any authenticated agent (workers included) can issue read-only queries against the swarm DB. Unblocks the 4-week-stale worker → Linear interaction path: workers can now fetch their own `oauth_tokens` row and hit Linear's GraphQL API via the `linear-interaction` skill without round-tripping through the lead. Acknowledged trade-off: workers gain full read access to `oauth_tokens`, `configs` (still encrypted at rest), and every other DB row. Long-term path is dedicated `linear-*` MCP tools so the trust boundary can shrink back to lead-only `db-query`. HTTP `/api/db-query` remains API-key gated as before. Tool description and `MCP.md` / `docs-site/.../reference/mcp-tools.mdx` synced

### Fixed
- **Docker `Build + Publish + Deploy` workflow has been red on every push to `main` since #407** (#416, DES-294). Three latent bugs in `Dockerfile.worker` shipped together because CI's only opencode-touching signal was the build itself, which hit the version-pin failure long before the runtime issues could surface:
  1. `OPENCODE_VERSION` bumped `0.5.10 → 1.14.30` to match the `@opencode-ai/sdk` pin. `opencode.ai/install` resolves versions via `anomalyco/opencode`, whose earliest tag is `v1.3.17`. The old pin's release page 301'd (so the installer kept going) but the tarball returned a 9-byte HTTP 404 body that `tar xz` rejected with `gzip: stdin: not in gzip format`
  2. `ENV PATH="/home/worker/.opencode/bin:$PATH"` set immediately after the install — the opencode installer only patches `~/.bashrc`, so non-interactive shells (the entrypoint, gosu drops, the SDK's `cross-spawn`) missed it and `docker-entrypoint.sh:166`'s `command -v opencode` would `FATAL` in production
  3. `chown -R worker:worker /home/worker` after the root-side `npm install -g` + `qa-use install-deps` block, so opencode (running as worker uid 1001) doesn't `EACCES` on its first `mkdir /home/worker/.cache/opencode`
  Plus `MODEL_OVERRIDE` is now forwarded through `scripts/e2e-docker-opencode.ts` so the Docker test can pin a model without editing the script. Four follow-up bugs uncovered during end-to-end verification (plugin path resolves to a non-existent location in the bundled binary; `agent_tasks.provider` / `.model` and `agents.provider` / `.lastActivityAt` not persisted; runner `Failed to save cost data: 400`) are documented in `thoughts/taras/qa/2026-05-03-opencode-integration-des294.md` for separate follow-up

## [1.73.4] - 2026-04-30

### Fixed
- **Worker auto-clone leaves repos owned by `root:root`, breaking subsequent runner sessions with `fatal: detected dubious ownership`.** `docker-entrypoint.sh` runs as root until the final `gosu worker` exec, so the auto-clone block was cloning repos as root and the worker user couldn't run `git` against them on later boots. The auto-clone loop now invokes `gh repo clone` / `git pull` via `gosu worker bash -c …` so `.git` ends up owned by `worker:worker`. The `2>/dev/null` mask on `git pull` (which had been hiding this exact failure on subsequent boots) is also removed (#398)
- **Defense-in-depth: `git config --system --add safe.directory '*'` early in entrypoint** so any other root-vs-worker uid mismatch on `/workspace` (Archil/FUSE mounts, host-mounted volumes, manually-created paths) no longer trips the "dubious ownership" check (#398)
- **Slack `event_id` idempotency on the task-creation path (DES-293).** Slack retries event deliveries on 3s timeout / 5xx, so a slow handler (e.g. one that fetches thread context before calling `createTaskExtended`) was producing N duplicate task rows from a single user message — root cause of the 2026-04-30 multi-session race (1 user message → 3 task rows → 3 Researcher sessions → 3 duplicate Jira pushes). New in-memory cache `src/slack/event-dedup.ts` keyed by `body.event_id` (5-min TTL, `unref`-ed cleanup timer) is checked at the top of `app.event("message")` and the assistant `userMessage` middleware. On a hit the handler logs `dropping Slack retry: event_id=…` and returns early so Bolt acks 200 OK and Slack stops retrying. Single-process design — Socket Mode means all events flow through one WebSocket; if we ever horizontally scale the API, swap in a DB- or Redis-backed cache (#396)
- **Terminal-status idempotency in `completeTask` / `failTask` / `store-progress` (DES-292).** Re-completing or re-failing a terminal task was overwriting `output`/`finishedAt`, re-emitting `task.completed` / `task.failed` on `workflowEventBus`, inserting duplicate `task_status_change` log rows, triggering `business-use ensure` with a now-failing validator, indexing duplicate memory entries, and **creating duplicate follow-up tasks to lead** — the downstream noise from the same 2026-04-30 race. `src/be/db.ts` `completeTask` / `failTask` now early-return `null` when the task is already terminal (mirrors `cancelTask`); `src/tools/store-progress.ts` short-circuits before any side-effects with `wasNoOp: true`, so the post-transaction memory-write and follow-up-task-creation blocks are gated on `!wasNoOp`. First-call-wins (#397)
- **Partial task-ID search on the new-UI tasks list page (DES-286).** `getAllTasks` and `getTasksCount` in `src/be/db.ts` now match `(task LIKE ? OR id LIKE ?)`, and the search-input placeholder reads `Search by description or ID...`. Pasting the first 6–8 characters of a task UUID surfaces it (#394)

## [1.73.3] - 2026-04-30

### Added
- **Memory dashboard at `/memory`** in the new-UI. New router page, sidebar entry, `useMemory` hook, and shared `<CollapsibleDescription>` component. Surfaces memory entries with scope, source, tags, and per-row delete; lists agents and recent indexing activity
- **Memory HTTP API** — new `src/http/memory.ts` exposing `POST /api/memory/index`, `POST /api/memory/search`, `POST /api/memory/re-embed`, `GET /api/memory`, and `DELETE /api/memory/:id`. All routes registered via the `route()` factory and surfaced in `openapi.json` + `docs-site/content/docs/api-reference/memory.mdx`
- **Workflows-detail page improvements** in the new-UI — richer node/run rendering on `/workflows/:id` and surfaced workflow context on `/tasks/:id`

### Changed
- `scripts/seed.ts` + `scripts/seed.default.json` extended with memory + workflow fixtures used by the new dashboard

## [1.73.2] - 2026-04-30

### Changed
- Regenerated `openapi.json` and `docs-site/content/docs/api-reference/**` to track route metadata (no functional changes)

## [1.73.1] - 2026-04-30

### Fixed
- **Slack tree connectors render misaligned in Slack's proportional sans-serif font.** Box-drawing characters (`├ └ │`) shift unpredictably across glyph widths, so progress blocks looked broken under nested children. Switched to a single `↳` indent with 3-space continuation, which renders cleanly regardless of font (#392)

## [1.73.0] - 2026-04-29

### Added
- **API runtime image now ships `bun` + `python3`** so the script-workflow executor can run `ts` and `python` script nodes inside the API container. The compiled API binary doesn't include the `bun` CLI itself; the `bun` static binary is now copied from the `oven/bun:latest` builder stage (already cached in the build image) instead of re-fetched. `python3` installed via `apt-get --no-install-recommends` with apt lists cleaned. Image stays lean — only adds `python3` + the bun static binary. Repro that motivated the fix: workflow `script-backends-test` failed on `ts`/`python` nodes with `Executable not found in $PATH: "bun" / "python3"` (#391)
- **`DEFAULT_APP_URL` shared constant** at `src/utils/constants.ts` (`https://app.agent-swarm.dev`) — used as the dashboard fallback for Slack task links, workflow HITL approval URLs, and any other call sites that previously hard-coded a local default. `getTaskLink()` now always returns Slack mrkdwn link syntax (no more plain-text task IDs) by falling back to `DEFAULT_APP_URL` when `APP_URL` is unset; URL pattern updated to `/tasks/:id` to match the new-UI dashboard route. `buildProgressBlocks` now routes through `getTaskLink()` so progress headers also link out (#390, DES-283)

### Changed
- Default models updated in workflow executors (`raw-llm.ts`, `validate.ts`); regenerated `openapi.json` and `docs-site/content/docs/api-reference/**`
- Jira `initJira()` / Linear `initLinear()` now overwrite stale `oauth_apps.redirectUri` values on boot (`upsertOAuthApp` heals existing rows when `JIRA_REDIRECT_URI` / `LINEAR_REDIRECT_URI` change, including the `MCP_BASE_URL`-preferred fallback)

## [1.72.0] - 2026-04-28

### Added
- **Claude Managed Agents harness provider** (`HARNESS_PROVIDER=claude-managed`). Sessions execute in Anthropic's managed cloud sandbox; the worker becomes a thin SSE relay that maps `client.beta.sessions.events.stream` events to the swarm's `ProviderEvent` union — no LLM process, no local CLI, no skill filesystem on the worker. New one-time `claude-managed-setup` CLI creates an Anthropic-side Environment, uploads `plugin/commands/*.md` skills via `client.beta.skills.create`, creates an Agent referencing those skills, and persists `MANAGED_AGENT_ID` + `MANAGED_ENVIRONMENT_ID` to `swarm_config` (encrypted). New env vars: `MANAGED_AGENT_ID`, `MANAGED_ENVIRONMENT_ID`, `MANAGED_AGENT_MODEL` (default `claude-sonnet-4-6`), `MANAGED_GITHUB_VAULT_ID`, `MANAGED_GITHUB_TOKEN`. `MCP_BASE_URL` must be HTTPS-public (Anthropic's sandbox calls `/mcp` from the cloud) — adapter and entrypoint fail-fast otherwise. Cost computation accounts for token rates **plus** Anthropic's $0.08/session-hour runtime fee. New-UI Integrations dashboard surfaces the same config (Phase 7). Provider design rationale + SDK quirks documented in [`/docs/guides/harness-providers#claude-managed-agents`](/docs/guides/harness-providers) (#384)
- **Devin harness provider** (`HARNESS_PROVIDER=devin`). New env vars: `DEVIN_API_KEY` (cog_*), `DEVIN_ORG_ID` (org_*), `DEVIN_POLL_INTERVAL_MS` (default 15s), `DEVIN_ACU_COST_USD` (default $2.25), `DEVIN_API_BASE_URL`, `DEVIN_MAX_ACU_LIMIT`. Standalone `.env.docker-devin.example` template added (#378)
- **Per-agent + global daily cost budgets** with refusal-at-claim. New tables `agent_budgets`, `swarm_budgets`, and `agent_pricing` (migrations 046 + 047). New routes `GET /api/budgets`, `PUT /api/budgets/{agentId}`, `GET /api/pricing` plus session-cost recompute on Codex sessions. Workers honor budgets in `poll-task` / `task-action` claim gates — refused claims emit a Slack notification via `budget-refusal-notify`. Backoff timing for refused-budget retries lives in `src/utils/budget-backoff.ts` (#385)
- **Budgets + spend dashboard at `/budgets`** in the new-UI (DES-278). New router page, sidebar entry, `useBudgets` hook, and `useIntegrationsMeta` API client wiring. Surfaces global + per-agent budgets, current spend, and refusal events (#386)
- New CLI command `claude-managed-setup` (run from your laptop) — bootstraps the Anthropic-side Agent + Environment and persists IDs to `swarm_config`. `--force` recreates from scratch
- New CLI command `codex-login` — interactive ChatGPT OAuth bootstrap for Codex workers (refactored out of the in-tree Codex setup)

### Changed
- `package.json` version bump to `1.72.0`; regenerated `openapi.json` and `docs-site/content/docs/api-reference/**`
- `runner.ts` claim path now consults the budget-admission gate before promoting `pending` → `in_progress`; refusal records a session-cost row with `cost_source = "refusal"`
- README "Multi-provider" line now lists Claude Code, Codex, pi-mono, **Devin**, and **Claude Managed Agents**

## [1.71.2] - 2026-04-28

### Fixed
- `initJira()` / `initLinear()` now prefer `MCP_BASE_URL` over the localhost default when `JIRA_REDIRECT_URI` / `LINEAR_REDIRECT_URI` are unset. The previous fallback was being persisted into `oauth_apps.redirectUri` and used verbatim by the OAuth authorize flow, so prod was sending users back to `http://localhost:3013/...` after Atlassian/Linear consent — even though the UI displayed the correct request-derived URL. Existing rows are healed automatically by `upsertOAuthApp` on next boot

## [1.71.1] - 2026-04-27

### Added
- `DELETE /api/trackers/jira/disconnect` and `DELETE /api/trackers/linear/disconnect` — Jira disconnect deletes registered webhooks, OAuth tokens, and metadata; Linear revokes upstream and drops tokens. Both endpoints surface in the Integrations UI as a "Disconnect" button next to the OAuth status
- `/status` responses for both Jira and Linear now include the computed `redirectUri` so the OAuth cards can render it with a copy button. The `JIRA_REDIRECT_URI` / `LINEAR_REDIRECT_URI` form fields were removed (env vars still work as overrides)

### Changed
- OAuth flow opens in a new tab via `window.open` so the dashboard context survives the round-trip; status auto-refreshes on focus
- Webhook/redirect base URL is now derived from the inbound request when `MCP_BASE_URL` is unset; boot warns when `MCP_BASE_URL == APP_URL` (the prod misconfig)

### Fixed
- Jira/Linear "not configured" alert chips no longer wrap mid-pill on narrow viewports (`whitespace-nowrap` + extracted `CodeChip` helper)
- shadcn `AlertDescription` rendered each `<code>` chip on its own grid row because of `display: grid; gap-1`. Wrapping inline content in a single `<p>` collapses children into one grid item so chips flow inline as intended

## [1.71.0] - 2026-04-27

### Added
- **Jira Cloud integration** — full OAuth 3LO authorization code flow against `api.atlassian.com`, cloudId resolution via `/oauth/token/accessible-resources`, and a typed `jiraFetch()` that prepends `/ex/jira/{cloudId}`, refreshes on 401, and respects 429 `Retry-After`. New routes: `GET /authorize`, `GET /callback`, `GET /status`, `POST /webhook/:token`, `POST /api/trackers/jira/webhook-register`, `DELETE /api/trackers/jira/webhook/:id`. Inbound: assignee→bot transitions and @-mention comments create swarm tasks; outbound: lifecycle events (`task.created/completed/failed/cancelled`) post unicode-emoji plaintext comments back to the originating issue. Webhook auth uses URL-path token (timing-safe compare) — Atlassian doesn't HMAC-sign OAuth 3LO dynamic webhooks (Errata I8). Webhook keepalive runs every 12h and refreshes any registration with <7d to expiry. New ADF (Atlassian Document Format) recursive walker for inbound comment/issue body parsing. Migration `043_jira_source.sql` adds `jira` to the `agent_tasks` source CHECK constraint. 57 new unit tests across `jira-metadata`, `jira-webhook`, `jira-sync`, `jira-oauth`, `jira-outbound-sync`, `jira-webhook-lifecycle`. Full integration guide at [`/docs/integrations/jira`](/docs/integrations/jira). New Integrations UI card with cloudId/siteUrl/scope/expiry/webhook count + copyable redirect URL (#382)
- New tracker provider `jira` is now recognized by `tracker-status`, `tracker-link-task`, `tracker-map-agent`, and `tracker-sync-status` MCP tools

### Fixed
- `botAccountId` cache moved to a `globalThis`-keyed slot so all module instances share the same value across cache-busting dynamic imports under `bun:test`'s parallel file runner. Fixes a CI-only test-isolation gap in `jira-sync.test.ts`
- Two test files using `mock.module` on real modules (`jira-oauth.test.ts` mocking `oauth/wrapper`, `jira-webhook.test.ts` mocking `jira/sync`) switched to `spyOn` against namespace imports — `mock.module` overrides leak across the test process and broke victim files when bun:test's parallel-file order put the mocking file first

## [1.70.0] - 2026-04-24

### Added
- Uniform `contextKey` column on `agent_tasks` populated at every task-ingress site (Slack, AgentMail, GitHub, GitLab, Linear, scheduler, workflow, `send-task`). Schema: `task:slack:{channelId}:{threadTs}`, `task:agentmail:{threadId}`, `task:trackers:github:{owner}:{repo}:{issue|pr}:{number}`, `task:trackers:gitlab:{projectId}:{mr|issue}:{iid}`, `task:trackers:linear:{issueIdentifier}`, `task:schedule:{scheduleId}`, `task:workflow:{workflowRunId}`. Migration 041 adds nullable `contextKey` plus `(contextKey, status)` composite index. Child tasks auto-inherit from parent via `parentTaskId` (#358)
- Cross-ingress sibling-task awareness (phase 2): reader-side prompt injection surfaces sibling/parent tasks sharing the same `contextKey` so workers see related work across ingress paths. Includes additive `ADDITIVE_SLACK` buffer generalization and Linear hard-refuse UX fix (#359)
- New harness-providers guide at [`/docs/guides/harness-providers`](/docs/guides/harness-providers) covering the `ProviderAdapter` contract, task↔session lifecycle, raw session-log pipeline, swarm-MCP exposure, system-prompt composition/delivery, skills handling, and a 15-step walkthrough grounded in the claude / pi / codex reference adapters (`docs-site/content/docs/(documentation)/guides/harness-providers.mdx`)
- `slack-post` gains an optional `threadTs` parameter so the lead can post threaded replies under an existing message, and a sibling `slack-start-thread` tool posts a top-level message and returns `{ channelId, ts }` so subsequent `slack-post` calls can thread under it. Unblocks daily-digest flows where the parent is a summary and the body is an in-thread reply (#373)
- `GET /api/mcp-oauth/{id}/authorize-url` returns `{ providerUrl }` (Bearer-authed) so the dashboard Connect flow can XHR-then-navigate and keep Bearer auth on the authed endpoint while letting the browser follow the provider redirect directly (#372)

### Fixed
- `core.ts` HTTP middleware now honors per-route `auth: { apiKey: false }` via a `routeRegistry` lookup instead of a hardcoded exception list, so `/api/mcp-oauth/callback` and other opt-out routes no longer 401 on API_KEY swarms. Unknown paths still fail closed. Adds middleware unit tests (#367, #372)
- Docker entrypoint no longer inlines MCP credentials (OAuth Bearers, static headers, env-backed secrets) into `/workspace/.mcp.json` at boot; it now only uses installed-server names to seed `settings.json` permission patterns. The per-session merge in `claude-adapter.ts` is extracted into a pure `mergeMcpConfig` and flipped so installed servers from the API **override** on-disk entries, restoring the "resolve at dispatch time" guarantee from 1.69.0 so OAuth re-auth, secret rotation, and install/uninstall propagate without worker restart. 8 new unit tests cover precedence, uninstall propagation, and staleness (#369, #371)
- MCP OAuth `Authorization` header now normalizes `token_type: "bearer"` to capital `Bearer`, so providers like Amplitude's MCP (which reject the RFC 6749 lowercase form despite RFC 6750 being case-insensitive) accept the token. Non-bearer schemes pass through verbatim (#370)
- `update-profile` tool now gates `Bun.write("/workspace/SOUL.md" | "/workspace/IDENTITY.md")` on `requestInfo.agentId === process.env.AGENT_ID`, so test-suite fake `WORKER_ID`s no longer overwrite a real container's identity files. Also raises `IDENTITY_FILE_MIN_LENGTH` in `src/hooks/hook.ts` from 100 → 500 as defense-in-depth against the Stop hook syncing short sentinel writes back into the DB (#374)

## [1.69.1] - 2026-04-23

### Added
- `ENABLE_PROMPT_CACHING_1H=1` is now set by default for every Claude Code session spawned via `ClaudeAdapter`. Opt out via `swarm_config` or environment (`ENABLE_PROMPT_CACHING_1H=0`). Regenerated `openapi.json` + API reference pages for the version bump

## [1.69.0] - 2026-04-22

### Added
- **OAuth 2.0 MCP support for headless swarms** — end-to-end support for OAuth 2.0-protected MCP servers running inside worker containers. Workers resolve a valid access token at dispatch time (refreshing on expiry), inject it into the provider config, and propagate token-refresh failures back to the task without leaking tokens into logs or prompts (#357)
- `POST /api/mcp-oauth/{mcpServerId}/authorize` / `GET /api/mcp-oauth/callback` — browser-driven OAuth authorization code flow for user-scoped MCP servers (#357)
- `POST /api/mcp-oauth/{mcpServerId}/manual-client` — operator-supplied client credentials for MCP servers that don't implement dynamic client registration (#357)
- `GET /api/mcp-oauth/{mcpServerId}/metadata` / `GET /api/mcp-oauth/{mcpServerId}/status` — metadata discovery (RFC 8414) and per-server OAuth status for the Integrations UI (#357)
- `POST /api/mcp-oauth/{mcpServerId}/refresh` / `DELETE /api/mcp-oauth/{mcpServerId}` — manual refresh and revocation endpoints (#357)
- New MCP OAuth panel in the dashboard (`new-ui/src/pages/mcp-servers/[id]/mcp-oauth-panel.tsx`) for authorize / refresh / revoke / manual-client management, with live status from `use-mcp-oauth.ts` (#357)
- Encrypted-at-rest OAuth token storage via migration `041_mcp_oauth_tokens.sql`, reusing the `swarm_config` AES-256-GCM encryption key; access tokens are never returned over HTTP (#357)
- Dummy OAuth MCP server reference implementation at `scripts/dummy-oauth-mcp/` for local testing of the full flow (authorization code, PKCE, dynamic client registration, refresh) (#357)
- 1100+ lines of new test coverage across `src/tests/mcp-oauth-*.test.ts` (queries, resolve-secrets, ensure-token, wrapper) (#357)

## [1.68.0] - 2026-04-22

### Added
- New `/integrations` dashboard page that lets operators configure third-party integrations (Slack, GitHub, GitLab, Linear, Sentry, AgentMail, Anthropic, OpenRouter, OpenAI, Codex, business-use) without hand-editing `.env`. Frontend-only catalog in `new-ui/src/lib/integrations-catalog.ts`, one form field per known `swarm_config` key, with labels, help text, docs links, and category/search filters (#364)
- `POST /api/config/reload` — thin wrapper over the existing `/internal/reload-config` so the Integrations UI can apply saved values live (re-inits AgentMail, GitHub, Linear, stops/starts Slack socket mode) without a process restart (#364)
- `GET /api/config/env-presence?keys=K1,K2,...` — returns `{ presence: { KEY: boolean } }` so the UI can surface which values come from the deployment env vs the DB without ever pushing raw env values to the browser (#364)
- Per-field **Replace** / **Clear** affordances on the Integrations detail page. Secrets render masked (`••••••`); non-secret values (emails, channel names, flags) edit in place. Save auto-invokes reload and toasts which integrations were re-initialized (#364)
- Source chips on each field: `db+env` (live), `env (deploy)` (no DB row), `db (pending reload)` — rendered via shadcn Tooltip for fast hover reveal. Collapsible legend on the list page explains every chip (#364)

### Changed
- Sidebar restructured: Chat and Services hidden (routes still accessible); new **AI** group (Skills, MCP Servers); new **Configuration** group (Integrations, Templates, Approvals, Repos). Breadcrumbs now resolve integration ids to display names (`github` → "GitHub") and include proper-case labels for Integrations and API Keys (#364)
- Toaster references the correct Tailwind v4 CSS vars (`--color-popover` instead of `--popover`) and pins `!bg-popover` so toasts are opaque instead of translucent (#364)

## [1.67.5] - 2026-04-22

### Added
- Centralized secret scrubber (`src/utils/secret-scrubber.ts`) that replaces sensitive env values and known-shape tokens (GitHub PATs, Anthropic/OpenAI/OpenRouter `sk-*` keys, Slack `xox*`, JWTs, AWS access keys, Google API keys) with `[REDACTED:<name>]` markers at every text-egress point — adapter log files, `session_logs` writes, pretty-printed stdout, stderr dumps — so credentials never leak into `/workspace/logs/*.jsonl`, the `session_logs` SQLite table, or container stdout shipped to log aggregators (#363)
- `CLAUDE.md` contributor note directing future code that logs/prints/transports sensitive values to wrap emitted strings with `scrubSecrets()` at the egress point (#363)

## [1.67.4] - 2026-04-21

### Fixed
- Slack thread follow-ups that `@`-mention a different user/bot (e.g. `@Devin wdyt?`) no longer create spurious tasks for the swarm agent. Both the router thread-follow-up branch (`src/slack/router.ts`) and the `ADDITIVE_SLACK` buffer branch (`src/slack/handlers.ts`) now use a new `hasOtherUserMention()` helper and bail when the message mentions another `<@U...>` and does not mention our bot (#355)

## [1.67.3] - 2026-04-21

### Added
- `PRAGMA busy_timeout = 5000` on every SQLite connection (`src/be/db.ts`, applied on both fresh-DB and `Database.deserialize` paths) so concurrent writer contention (heartbeat sweep vs. `/ping`, `/close`, agent registration) waits out the lock instead of failing instantly with `SQLITE_BUSY` (#354)
- Process-level `uncaughtException` / `unhandledRejection` log-and-continue handlers in `src/http/index.ts` as defense-in-depth against a single bad request taking the API pod down (#354)
- Composite index on `agent_tasks(slackChannelId, slackThreadTs, status)` (migration 040) to speed up Slack thread lookups used by the follow-up re-delegation guard (#345)
- Hero wireframe video back in `README.md` plus reproducible Remotion source in `assets/video-source/` (two compositions: daily-evolution and slack-to-pr) (#350)

### Changed
- Removed hardcoded seed users from migration 031; added `scripts/backfill-seed-users.sql` for manual re-seeding (#343)
- Lead agent session template now references `manage-user` tool for registering unknown users from Slack (#343)
- Lead session prompt and `task.worker.completed` / `task.worker.failed` templates updated to explicitly forbid re-delegating follow-up results back to a worker (#345)

### Fixed
- API server no longer crashes with an unhandled `SQLiteError: database is locked` when heartbeat and HTTP writers race on the `agents` row — `busy_timeout` plus process-level guards together stop a single lock collision from failing every in-flight request (#354)
- Duplicate Slack responses caused by the lead re-delegating follow-up tasks: `send-task` now blocks re-delegation when the thread already has a completed task within the last 48 hours, and the follow-up template discourages it at the prompt layer (#345)

## [1.67.2] - 2026-04-17

### Added
- `sqlite-vec` native extension bundled in Docker server image for vector similarity search; new `SQLITE_VEC_EXTENSION_PATH` env var points at the extension inside the container

### Changed
- Bumped bundled Claude Code CLI version in `Dockerfile.worker` from 2.1.109 to 2.1.112

## [1.67.1] - 2026-04-15

### Fixed
- `SECRETS_ENCRYPTION_KEY` / `SECRETS_ENCRYPTION_KEY_FILE` / on-disk `.encryption-key` now also accept a 64-character hex-encoded 32-byte key (e.g. `openssl rand -hex 32`) in addition to the existing base64 format. Existing base64 keys keep working unchanged.
- Invalid-key errors now include the exact generation commands (`openssl rand -base64 32` or `openssl rand -hex 32`) and call out the common `openssl rand -base64 39` mistake, instead of just reporting the byte count.

### Docs
- New **Encryption Key** section in the Docker Compose deployment guide covering resolution order, generation, backup, common mistakes, and first-time migration from plaintext
- `SECRETS_ENCRYPTION_KEY` and `SECRETS_ENCRYPTION_KEY_FILE` added to the Environment Variables reference

## [1.67.0] - 2026-04-14

### Added
- Encrypted-at-rest storage for `swarm_config` `isSecret=1` rows using AES-256-GCM
- New `SECRETS_ENCRYPTION_KEY` / `SECRETS_ENCRYPTION_KEY_FILE` env vars for providing the master key (otherwise auto-generated at `<data-dir>/.encryption-key` only when the DB does not yet contain encrypted secret rows — e.g. a fresh DB or first upgrade from plaintext-only secrets)
- Auto-migration of legacy plaintext secrets to ciphertext on first boot after upgrade

### Security
- `swarm_config` API now rejects reserved keys `API_KEY` and `SECRETS_ENCRYPTION_KEY` (case-insensitive) at the HTTP, MCP, and DB layers — these remain environment-only and can no longer be stored in the SQLite config store
- Secrets are no longer stored as plaintext in `agent-swarm-db.sqlite`; on-disk rows carry only base64-encoded AES-256-GCM payloads of `iv || ciphertext || authTag`

### Operator notes
- Upgrade is transparent as long as the same encryption key remains available across restarts; legacy plaintext secrets are auto-migrated on first boot after upgrade
- Existing databases that already contain encrypted secret rows now fail closed if the encryption key is missing, instead of silently auto-generating a different key
- **First-time migration safety:** If upgrading from plaintext without `SECRETS_ENCRYPTION_KEY` set, a one-time plaintext backup is created at `<db-path>.backup.secrets-YYYY-MM-DD.env` before encryption. **Delete this file after verifying your encryption key is backed up.**
- **Back up and preserve the actual encryption key material alongside your SQLite DB** — whether it comes from `SECRETS_ENCRYPTION_KEY`, `SECRETS_ENCRYPTION_KEY_FILE`, or an auto-generated `.encryption-key`. Losing that key means losing all encrypted secrets with no recovery path
- Do not switch between env/file/auto-generated key sources unless the underlying base64 key value is identical
- Key rotation is not yet supported (follow-up release)

## [1.66.0] - 2026-04-13

### Added
- `swarmVersion` column on `agent_tasks` — each task is stamped with the current package.json version at creation time, enabling benchmarking agent performance (cost, duration, tokens) across releases (#332)
- Task detail page shows "Swarm version" metadata row in the dashboard (#332)

### Changed
- Version bump 1.65.0 → 1.66.0 to mark the benchmarking tracking boundary (#332)

## [1.65.0] - 2026-04-12

### Added
- Memory TTL support — memories can now have an `expiresAt` field; expired memories are automatically excluded from search results (#327)
- Memory staleness management with access tracking — `accessCount` field tracks how often a memory is retrieved, enabling recency-aware reranking (#327)
- `memory-delete` MCP tool for explicit memory removal (#327)
- Memory provider abstraction layer (`EmbeddingProvider`, `MemoryStore` interfaces) for pluggable storage and embedding backends (#327)
- Memory reranker combining vector similarity, recency decay, and access frequency into a unified relevance score (#327)

### Changed
- Memory system refactored from monolithic `db.ts` functions into modular `src/be/memory/` provider architecture with SQLite+sqlite-vec store and OpenAI embedding provider (#327)
- `memory-search` now uses the reranker pipeline for improved result quality (#327)
- `inject-learning` and `store-progress` updated to support new memory metadata fields (#327)

## [1.64.1] - 2026-04-11

### Added
- Anonymized telemetry integration — tracks high-level task lifecycle events (created, started, completed, failed, cancelled), server start, and worker session start/end. Opt-out via `ANONYMIZED_TELEMETRY=false` (#325)

### Fixed
- Rate limit detection now matches "hit your limit" error messages in addition to existing patterns (#324)
- Workflow `mustPass` validation failures now cancel only the failed branch's downstream nodes instead of the entire workflow run; parallel/sibling branches continue executing (#322)
- Published package now includes `tsconfig.json`

## [1.64.0] - 2026-04-10

### Changed
- Release cut after merging the latest `main`, carrying forward the Codex ChatGPT OAuth support, provider-auth documentation, and telemetry updates already landed on this branch.

## [1.63.1] - 2026-04-10

### Added
- `agent-swarm codex-login` now supports an interactive ChatGPT OAuth flow for Codex workers: it prompts for the target swarm API URL, uses best-effort masked API key input, stores credentials as the global `codex_oauth` config entry, and documents the laptop-to-Docker-Compose restore flow for deployed swarms.

### Fixed
- Codex Docker workers now convert stored `codex_oauth` credentials into the real `~/.codex/auth.json` format expected by the Codex CLI, so ChatGPT OAuth works after container boot without `OPENAI_API_KEY`.
- Codex tasks authenticated through ChatGPT OAuth now stamp `credentialKeyType=CODEX_OAUTH`, so the API Keys dashboard and cost tracking surfaces show OAuth-backed Codex usage alongside other credential types.

## [1.63.0] - 2026-04-09

### Added
- **Codex provider** — Run agents with OpenAI Codex via `HARNESS_PROVIDER=codex`. Wraps `@openai/codex-sdk` 0.118 to drive the `codex app-server` JSON-RPC protocol. Includes per-session MCP config (Streamable HTTP), slash-command skill inlining, AGENTS.md system-prompt injection, AbortController-based cancellation, tool-loop detection, heartbeat/activity reporting, and a typed model catalogue (gpt-5.4 default). Auth via `OPENAI_API_KEY` or `~/.codex/auth.json` (#100)
- Docker worker image installs the Codex CLI (`@openai/codex@0.118.0`) alongside Claude and pi-mono and ships a baseline `~/.codex/config.toml`; entrypoint validates codex auth, bootstraps `~/.codex/auth.json` from `OPENAI_API_KEY` via `codex login --with-api-key` at boot (idempotent), and mirrors slash-command skills into `~/.codex/skills/<name>/SKILL.md` (#100)
- Per-model pricing table for Codex models in `src/providers/codex-models.ts` (gpt-5.4, gpt-5.4-mini, gpt-5.3-codex, gpt-5.2-codex) sourced from developers.openai.com/api/docs/pricing — codex tasks now record real `totalCostUsd` in `session_costs` and contribute to dashboard cost summaries (#100)
- `name` and `provider` columns on the `api_key_status` table — pooled credentials now carry an auto-derived harness provider (claude/pi/codex) and an optional human-friendly label settable from the dashboard. New `PATCH /api/keys/name` endpoint and the API Keys page in the dashboard gains a Name column (click to rename via Dialog) and a Provider dropdown filter (#100)
- Provider-aware credential pooling — `resolveCredentialPools` accepts a `provider` hint and only pools env vars relevant to the active harness, so a codex worker no longer stamps a stale `CLAUDE_CODE_OAUTH_TOKEN` on its task records (#100)
- Codex `[context-overflow]` failure rewrite — when a codex turn hits the context window, the failure message is rewritten with a clear prefix and points users at Linear DES-143 for the auto-compaction follow-up. Codex `reasoning`, `todo_list`, and `agent_message` deltas now flow as `custom` ProviderEvents (`codex.reasoning`, `codex.todo_list`, `codex.message_delta`) so future UI surfaces can render them without raw_log scraping (#100)
- `scripts/e2e-docker-provider.ts` now supports `--provider codex` and `--provider all` (claude+pi+codex) for end-to-end Docker testing (#100)
- Codex log support in the dashboard's session log viewer — `parseSessionLogs` dispatches on `cli === "codex"` and maps Codex's `item.completed` events (`agent_message`, `mcp_tool_call`, `command_execution`, `reasoning`, `file_change`, `web_search`, `todo_list`) to the same ContentBlock schema used by claude/pi (#100)
- Slack message deduplication with `slackReplySent` flag — when agents post results via `slack-reply`, the task completion message shows a minimal one-liner instead of duplicating the full output (#314)
- Tree-based Slack status messages — parent tasks render child task progress in a visual tree with status icons, indentation, and overflow handling (#314)
- Slack thread buffer (`ADDITIVE_SLACK=true`) — non-mention thread replies are captured, debounced, and batched into a single follow-up task with dependency chaining (#314)
- `!now` command in Slack threads to flush the additive buffer immediately without dependency chaining (#314)
- `SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION` env var — when `true`, thread follow-up routing and additive buffering require an explicit @mention (#313)
- `slackChannelId`, `slackThreadTs`, `slackUserId` parameters on `send-task` MCP tool for explicit Slack context propagation (#314)
- GitHub eyes reaction (👀) automatically added when agents pick up GitHub-sourced tasks — supports issue comments, PR review comments, PR reviews, and issue/PR bodies (#310)
- Discoverability Optimizer agent template added to `docker-compose.example.yml` (#311)

### Fixed
- Codex adapter `peakContextPercent` no longer clamps to 100% on chatty turns — the SDK reports `input_tokens` as per-turn-cumulative across every model invocation (with cached portions counted at every roundtrip), which routinely exceeds the model's context window even when no individual call did. New formula uses `(input - cached + output) / window` as a peak proxy (#100)
- Codex adapter `contextPercent` is now emitted on the same 0-100 scale as claude/pi (was 0-1 fraction), so the dashboard's `Peak %` cell renders correctly via `.toFixed(0)` (#100)
- Dashboard `model` badge falls back to `costs[0]?.model` when `task.model` is null — codex tasks created without an explicit model in the POST body now display the actual model used (recorded by the runner in `session_costs`) (#100)
- DataGrid wrapper auto-detects editable columns and only suppresses cell focus when none are present — read-only tables are unaffected, editable columns can now take focus (#100)
- Codex SDK binary path resolved via `CODEX_PATH_OVERRIDE` env var (`/usr/bin/codex` in the Docker image) — the bundled SDK can no longer `require.resolve("@openai/codex")` from inside a Bun-compiled executable, so the override sidesteps the failure (#100)

### Changed
- Slack completion messages now conditionally show minimal or full output based on whether the agent already posted via `slack-reply` (#314)
- Buffer flush messages show dependency status ("queued pending completion" vs "batched into task") (#314)

## [1.59.3] - 2026-04-08

### Fixed
- Slack assistant thread: `file_share` messages now correctly route to the lead agent instead of being silently dropped (DES-138, #304)
- Slack assistant `setStatus`/`setTitle` calls wrapped with error handling to prevent crashes in non-assistant threads

### Changed
- `registerRegisterAgentMailInboxTool` renamed to `registerRegisterAgentmailInboxTool` for naming consistency
- Docker Compose example updated: content reviewer worker now uses `pi` harness provider with `moonshotai/kimi-k2.5` model via OpenRouter
- MCP.md regenerated to reflect tool registration changes

## [1.59.2] - 2026-04-07

### Changed
- Slack tools (`slack-reply`, `slack-read`) moved from core to deferred — only loaded when task has Slack context (#298)
- Slack prompt instructions now conditionally injected via `system.agent.worker.slack` template only for Slack-originated tasks (#298)
- New `system.agent.code_quality` template added to all session composites for repository guidelines enforcement (#298)
- Repository guidelines (PR checks, merge policy, review guidance) now injected into system prompt from per-repo configuration (#298)
- `get-repos` and `update-repo` tools added to deferred tools set (#294)

### Fixed
- Repos edit modal and added repository detail page in dashboard UI (#301)
- Task table sort state now preserved across data refreshes (#300)
- Schedule UI showing wrong "Runs At" time for future dates (#299)
- Slack template variables now use `VariableDefinition` type for proper validation (#298)

## [1.59.0] - 2026-04-04

### Added
- Unified user identity system — canonical user registry with cross-platform resolution across Slack, GitHub, GitLab, Linear, and email (DES-51, #287)
- `resolve-user` MCP tool for looking up user profiles by any platform identifier
- `manage-user` MCP tool for lead-only CRUD operations on user profiles
- Per-repo guidelines system — configurable PR checks, merge policy, and review guidance per repository (#294)
- `get-repos` and `update-repo` MCP tools for lead repo management with guidelines
- Requesting user identity surfaced in task details and agent prompts (#292)
- User management skill for creating and managing user profiles across platforms

### Changed
- Slack, GitHub, GitLab, and AgentMail handlers now resolve requesting user identity and attach it to tasks
- UX principles template generalized — replaced Desplega-specific references with placeholders

### Fixed
- Heartbeat system: aggressive reboot sweep and boot triage improvements
- `allowMerge` edge case in repo guidelines and removed type duplication
- `requestedBy` added to Trigger interface, removing double cast workaround

## [1.57.5] - 2026-04-02

### Added
- Auto-generated `llms.txt` for AI discoverability on the landing page (#283)

### Changed
- Runner structured output fallback refactored with discriminated union `FallbackResult` type for clearer error handling
- Dockerfile worker: updated plugin install commands and bumped `qa-use` to v2.11.0

### Fixed
- Workflow engine routes to correct port after validation instead of broadcasting to all ports (#280)
- Workflow script nodes now parse JSON stdout correctly for interpolation (#279)
- PostToolUse hook now validates minimum content length (100 chars) for SOUL.md/IDENTITY.md sync to prevent accidental profile corruption (#278)
- Bun test failure and typecheck error in test infrastructure (#281)

## [1.57.0] - 2026-03-31

### Added
- API key rate limit tracking and automatic rotation — tracks per-key rate limits, extracts reset times from Claude error messages, and rotates to available keys (#274)
- API Keys dashboard page with summary cards for monitoring rate limit status
- API key reference documentation and OpenAPI spec updates

### Changed
- `update-profile` tool now enforces minimum 200 character length for `soulMd` and `identityMd` fields to prevent accidental profile corruption (#272)
- Rate-limit availability fetch moved into `resolveCredentialPools` helper for cleaner code organization

### Fixed
- Profile min-length validation added server-side after repeated client-side failures (#272)
- Rate limit reset time extraction from Claude error messages

## [1.56.5] - 2026-03-30

### Changed
- GitHub event handling restricted to explicit human actions — PR closed/synchronize, reviews, CI checks are now suppressed by default to prevent cascade auto-merge behavior

## [1.56.3] - 2026-03-30

### Changed
- GitHub event handling restricted to explicit human actions — PR closed/synchronize, reviews, CI checks are now suppressed by default to prevent cascade auto-merge behavior
- New `GITHUB_EVENT_LABELS` env var (default: `swarm-review`) — label-based triggers for PR and issue events
- Heartbeat system rewritten with checklist-based approach and improved stall detection
- Session templates support added to hook system for dynamic prompt injection
- `maxTasks` schema limit increased to 100 in `get-swarm` output validation (DES-20)

## [1.55.0] - 2026-03-29

### Added
- `patch-workflow` MCP tool — partially update workflow definitions by creating, updating, or deleting individual nodes with automatic version snapshots
- `patch-workflow-node` MCP tool — partially update a single node in a workflow definition with automatic version snapshots
- `cancel-workflow-run` MCP tool — cancel running or waiting workflow runs, including all non-terminal steps and associated tasks (#265)
- Per-node `timeoutMs` support in workflow config — set custom timeouts for individual workflow nodes (#261)

### Removed
- Epics system deprecated — all epic MCP tools removed (`create-epic`, `get-epic-details`, `list-epics`, `update-epic`, `delete-epic`, `assign-task-to-epic`, `unassign-task-from-epic`, `tracker-link-epic`). Use workflows for multi-task orchestration instead
- `epicId` parameter removed from `send-task` and `store-progress` tools

### Fixed
- Workflow engine safeguards — cooldown periods, circuit breaker, and rate-limit detection to prevent runaway execution (#264)
- `validate` executor strict JSON schema disabled for OpenRouter compatibility (#263)
- `raw-llm` executor strict JSON schema disabled for OpenRouter compatibility (#262)

## [1.54.1] - 2026-03-27

### Added
- Stalled task auto-remediation and lead startup self-check — lead agent now triggers a heartbeat sweep on startup to detect and recover stalled tasks (DES-19, #256)
- `jq` added to API server Docker image for script node JSON parsing (#254)

### Fixed
- HITL loop resume — use successor routing instead of `findReadyNodes` for correct workflow loop re-entry (#257)
- Workflow engine loop support — iteration-aware idempotency keys allow workflows with cycles to re-execute nodes correctly (#255)
- HITL port-based routing for workflow resume — use port routing instead of direct node targeting (#253)
- Task details prompt expansion overflow — prevent large task descriptions from exceeding prompt limits (#258)
- Create follow-up tasks for already-tracked Linear issues (#252)
- Preserve context usage value on task completion (#251)
- Tool call progress normalization — handle case-insensitive tool names from different providers (pi-mono vs Claude)
- Store-progress dependency tracking for paused/resumed tasks

### Changed
- Deployment guide rewritten with step-by-step quick start, expanded volume architecture, and adding-workers instructions
- OpenAPI spec updated with HITL port-routing unit tests

## [1.53.0] - 2026-03-26

### Added
- MCP server management for agents — 7 new tools (`mcp-server-create`, `mcp-server-get`, `mcp-server-list`, `mcp-server-update`, `mcp-server-install`, `mcp-server-uninstall`, `mcp-server-delete`) with scope cascade (agent → swarm → global) and auto-injection into worker Docker containers (#248)
- Context usage tracking — monitor context window utilization and compaction events per task with `POST/GET /api/tasks/:id/context` endpoints, context extraction from Claude adapter and pi-mono, and visual indicators in task details (#247)
- Generic events table for tool/skill/session tracking (#246)
- Configurable DB seeding script with faker.js for realistic test data (DES-11, #245)
- Slack notifications dispatched when HITL approval requests are created (#241)
- Auto VCS PR number tracking for tasks
- Session log viewer UI redesign with markdown rendering, JSON tree, and visual polish
- Skill-check step added to `work-on-task` command (#249)

### Fixed
- `tracker-status` tool crash with undefined `req.requestInfo` (#243)
- Linear OAuth token auto-refresh (#244)
- Flaky CI test failures from shared mutable state race conditions
- Mock `slack/app` in workflow executor tests to prevent CI flake
- Use `tsc -b` for new-ui typecheck in CI and pre-push hook

### Changed
- Opus/Sonnet context window updated to 1M tokens

## [1.52.0] - 2026-03-25

### Added
- Skill system — full lifecycle for reusable procedural knowledge: create, install, publish, search, sync remote skills from GitHub repositories (#229)
  - Phases 1-6: data layer, API, filesystem bridge, system prompt injection, UI, and OpenAPI spec
  - 12 new MCP tools: `skill-create`, `skill-get`, `skill-list`, `skill-search`, `skill-install`, `skill-uninstall`, `skill-update`, `skill-publish`, `skill-delete`, `skill-install-remote`, `skill-sync-remote`
  - Scope resolution: agent → swarm → global
- Human-in-the-Loop (HITL) workflow executor — pause workflows for human approval or input via the dashboard (#228)
  - `request-human-input` MCP tool with support for approval, text, single-select, multi-select, and boolean question types
  - Approval requests UI at `/approval-requests/{id}`
  - Follow-up task auto-creation when approval requests are resolved (#234)
- Business-use instrumentation — track core system invariants across API + worker architecture via `@desplega.ai/business-use` (#237)
  - Task lifecycle, agent registration, and API boot flows
  - Optional: enters no-op mode when `BUSINESS_USE_API_KEY` is not set

### Fixed
- Server-side fallback for `sourceTaskId` on HITL approval requests (#238)
- Walk up directory tree to find `.mcp.json` for `X-Source-Task-Id` injection (#236)
- Explicit Slack metadata on HITL follow-up tasks (#235)
- Correct approval request URL path from `/requests/` to `/approval-requests/` (#233)
- Prevent runner crash when repo clone fails (#232)

## [1.51.0] - 2026-03-23

### Added
- Bot name aliases for GitHub @mentions via `GITHUB_BOT_ALIASES` env var — comma-separated list of alternative names that trigger the bot alongside `GITHUB_BOT_NAME` (#211)
- Channel activity poll trigger — lead agent can poll for new Slack channel messages since last cursor, enabling event-driven workflows (#218)
- Lead agents can now update any worker's profile via `update-profile` tool with the new `agentId` parameter (#225)
- Dynamic docs sitemap generation and 20 new documentation pages (#224)

### Fixed
- Session logs stored under wrong task ID after auto-claim pool task changes — removed redundant reassociation logic in `store-progress` (#226)
- Skip workflow-managed tasks from creating follow-up lead tasks — workflow engine handles sequencing via `resume.ts` (#226)

## [1.50.0] - 2026-03-23

### Added
- Workflow fan-out support — `next` field now accepts `string[]` for parallel execution of multiple nodes (#220)
- Configurable `onNodeFailure` on workflow definitions — `"fail"` (default) or `"continue"` to proceed with partial results (#220)
- Convergence gating — downstream nodes automatically wait for all fan-out predecessors to complete before executing (#220)
- Step deduplication — prevents duplicate steps when async tasks resume into convergence nodes (#220)
- Auto-claim for pool tasks — workers atomically claim unassigned tasks during poll instead of receiving notifications (#222)
- Session log reassociation for pool tasks — logs from pool trigger sessions are correctly linked to the real task ID (#222)
- `runnerSessionId` field on active sessions for session log tracking (#222)
- Active sessions API endpoint for updating provider session ID (`PUT /api/active-sessions/provider-session/{taskId}`) (#222)
- Schedule→Workflow triggering — when a schedule fires and an enabled workflow references that schedule in its `triggers` array, the workflow executes instead of creating a standalone task (#219)
  - Backward compatible: schedules without linked workflows still create tasks as before
  - Multiple workflows can reference the same schedule
  - `POST /api/schedules/:id/run` returns `workflowRunIds` when workflows are triggered
- Workflow-level `dir` and `vcsRepo` fields — all `agent-task` nodes that don't explicitly set these inherit the workflow-level defaults (#219)
  - Available for interpolation as `{{workflow.dir}}` and `{{workflow.vcsRepo}}`
- Prompt template registry — per-event customizable templates with scope resolution (global → agent → repo), wildcard matching, and version history (#208)
  - HTTP render endpoint for Docker workers to resolve templates via API
  - Templates UI (`templates-ui/`) with AG Grid list, Monaco editor, live preview, and template history
  - Seed runner/tool/session templates from code registry on API startup

### Fixed
- Workflow resume race condition — `finalizeOrWait` prevents stuck runs when no nodes are ready (#220)
- Retry logic uses convergence-aware node detection instead of blindly passing successors (#220)
- Worker/API DB boundary: moved `seed.ts` to `src/be/`, use DI pattern for resolver's DB access (#208)
- Test DB isolation for bun's single-process test model (#208)
- Migration version collision detection (#208)

## [1.49.0] - 2026-03-21

### Added
- `agent-swarm onboard` CLI wizard — interactive first-time setup that collects credentials, generates `docker-compose.yml` + `.env`, starts the stack, and verifies health (#206)
  - Presets: `dev`, `content`, `research`, `solo`
  - Progress indicator, `ANTHROPIC_API_KEY` support, Ctrl+C handling
  - Inline validation errors for integration steps (GitHub, GitLab, Sentry, Slack)
- `agent-swarm docs` command — show documentation URL with `--open` flag to launch in browser
- `agent-swarm claude` command — run Claude CLI with optional message and headless mode
- Workflow structured output support — agent-task nodes can define `config.outputSchema` for validated JSON responses (#207)
  - `store-progress` validates agent output against schema inline
  - Workspace scoping for agent-task executor via `vcsRepo`
- Workflow I/O schemas with explicit input mappings and data flow validation (#201)
- Fumadocs LLMs and OpenAPI integrations for docs site (#205)

### Changed
- CLI command renames: `setup` → `connect`, `mcp` → `api` (#206)
- `api` command gains `--db` flag for custom database file path
- CLI help rewritten as plain `console.log` with per-command `--help` support
- `connect` command auto-reads `API_KEY` from `.env`, uses random port, supports `APP_URL`

### Fixed
- Workflow validation: clear `nextRetryAt` when retries are exhausted (#207)
- Workflow validation: re-run validation after retry poller re-executes a step (#207)
- Workflow validation: normalize pass/fail across all executor types (#207)

## [1.48.0] - 2026-03-20

### Added
- Workflow I/O schemas with explicit input mappings and data flow validation (#201)
  - Node-level `inputs` mapping for cross-node data flow
  - Static data flow validation for input references
  - `triggerSchema` for validating trigger payloads
- Fumadocs LLMs and OpenAPI integrations for docs site (#205)
  - API Reference pages auto-generated from OpenAPI spec
  - Project selector for Documentation vs API Reference
  - `.md` extension support for LLM-friendly content
- CI merge gate for generated API docs drift detection
- SEO: automated inbound links to new documentation pages

### Changed
- API reference consolidated to single page with tag-based subsections
- Docs site sidebar navigation improved with API Reference visibility

### Fixed
- Docs site project selector visibility on all pages

## [1.47.0] - 2026-03-20

### Added
- Linear integration — bidirectional ticket tracker sync via OAuth + webhooks (#161)
  - OAuth 2.0 authorization flow with PKCE
  - Webhook handler for issue/comment events
  - `AgentSession` lifecycle tracking for Linear issues
  - Generic tracker abstraction layer (`tracker_sync` table) for future integrations
  - `.env.example` updated with Linear setup instructions
- Workflow engine redesign — DAG-based workflow automation with improved reliability (#196)
  - Executor registry architecture for extensible step types
  - Node I/O schemas with explicit input mappings and validation
  - Workflow-level `triggerSchema` validation
  - Static data flow validation for input mappings
  - Convergence deadlock fix with active edge tracking
  - Interpolation rewrite with unresolved variable tracking and deep config support
  - Slack notification executor for workflow steps
- Portless integration for local development — friendly URLs like `api.swarm.localhost:1355` (#200)
  - `dev:http` script uses portless by default
  - New `start:portless` script for production-like local runs
  - `.env.example` updated with portless configuration instructions
- `agent-fs` Claude plugin pre-installed in worker containers

### Changed
- Claude Code version pinned in Dockerfile.worker via `CLAUDE_CODE_VERSION` build arg (default: `2.1.80`) — replaces dynamic installer for reproducible builds (#202)
- Runner prompt generation is now provider-aware for pi skill prefix

### Fixed
- Corepack permissions — `COREPACK_HOME` redirected to user-writable directory to avoid "operation rejected by your operating system" errors (#202)
- `task.cancelled` outbound handler added for proper cancellation event propagation
- Follow-up tasks properly repoint `tracker_sync` for session lifecycle
- Read user message from `agentActivity` with proper stop signal handling
- Avoid duplicate responses — prefer `AgentSession` over issue comments
- [UI] Use node ID as graph label, remove schema sections from workflow inspector

## [1.45.1] - 2026-03-19

### Added
- Debug tab with database explorer — SQL query interface in the dashboard with Monaco editor, table browser sidebar, and AG Grid results display
- `db-query` MCP tool — lead-only read-only SQL queries against the swarm database (capped at 100 rows)
- `POST /api/db-query` REST endpoint for database inspection
- Agent-fs native integration — persistent, searchable filesystem shared across the swarm
  - Auto-registration on first container boot (idempotent)
  - Lead creates shared org, workers receive invitations automatically
  - System prompt conditionally includes agent-fs CLI usage instructions
  - `agent-fs` CLI and Claude plugin pre-installed in worker containers

### Changed
- Per-session MCP config — each Claude session gets its own `/tmp/mcp-{taskId}.json` config file instead of sharing `.mcp.json`, eliminating race conditions with concurrent sessions (#192)
- `--strict-mcp-config` flag ensures only per-session MCP servers are loaded (#192)
- Removed time-based `getAgentCurrentTask()` fallback — uses deterministic `sourceTaskId` only
- Slack metadata is now auto-inherited from the creator's current task via `X-Source-Task-Id` header — explicit `slackChannelId`/`slackThreadTs`/`slackUserId` params on `send-task` remain available as optional overrides (#191)

### Fixed
- Concurrency safety for Slack metadata auto-inheritance — pass `sourceTaskId` through MCP session context via `X-Source-Task-Id` header instead of guessing current task (#191)
- `send-task` now propagates `sourceTaskId` for accurate Slack metadata lookup

## [Unreleased]

### Added
- Multi-API-config UI for dashboard — connect to multiple swarm instances from a single browser (#189)
  - Slug-based connection data layer with localStorage persistence (Phase 1)
  - React context for multi-connection state management (Phase 2)
  - Sidebar swarm switcher and header connection name display (Phase 3)
  - Config page multi-connection management with URL param modal (Phase 4)
  - Health indicator dots in swarm switcher (Phase 5)

## [1.44.5] - 2026-03-17

### Added
- OpenAPI 3.1 spec at `/openapi.json` (~83KB, ~60 REST endpoints) generated from route registry (#184)
- Scalar interactive API docs at `/docs` — pre-authentication API explorer (#184)
- `MODEL_OVERRIDE` and `CAPABILITIES` env vars for content agents in `docker-compose.example.yml` (#165)
  - `content-writer`: `MODEL_OVERRIDE=opus`, capability: `content-writing`
  - `content-reviewer`: `MODEL_OVERRIDE=sonnet`, capability: `content-review` (uses Gemini via OpenRouter)
  - `content-strategist`: `MODEL_OVERRIDE=sonnet`, capability: `content-strategy`

### Changed
- `route()` factory replaces all raw `matchRoute()` calls — typed route definitions with Zod schemas for params, query, and body validation (#184)
- Lead agent now posts task results back to originating Slack threads (#183)
- Worker agents now post start/completion/failure updates to originating Slack threads (#183)

### Fixed
- Slack thread follow-ups route to lead when assigned agent is offline (#183)
- `parentTaskId` continuity preserved for follow-up tasks (#183)
- ARM compatibility for Docker Compose — added `platform: linux/amd64` to all services to fix `no matching manifest for linux/arm64/v8` on Apple Silicon Macs (#180)

### Added
- Rich Block Kit messages for all Slack responses — structured headers, context, sections, and action buttons (#177)
- Single evolving message per task — assignment, progress, and completion all update one message via `chat.update` (#177)
- Slack Assistant sidebar support with thread routing, suggested prompts, and typing status (#177)
- Interactive actions: follow-up modal for sending follow-up tasks, cancel with confirmation dialog (#177)
- Markdown-to-Slack format converter (`markdownToSlack`) for consistent formatting (#177)
- Per-agent write isolation on shared disk (#172)
  - Each agent can only write to its own subdirectory under `/workspace/shared/{category}/{agentId}/`
  - PreToolUse hook warns agents before writing to another agent's directory
  - PostToolUse hook detects "Read-only file system" errors and guides agents to use their own directory
  - Base prompt updated with per-agent directory convention and discovery commands
  - Slack download tool saves to per-agent download directory by default
- Claude credential validation — fail fast if no auth is set
- Pre-push hooks to match CI merge gate checks
- Working directory (`dir`) support for agent tasks (#159)
  - `send-task` and `task-action` accept `dir` parameter (absolute path) to set agent starting directory
  - Runner resolves `dir` for both new and resumed tasks with fallback chain: `task.dir` > `vcsRepo` clone path > default cwd
  - System prompt annotated with working directory context when non-default
- Content agent templates: writer, reviewer, strategist (#160, #162)
  - 3 new official templates: `official/content-writer`, `official/content-reviewer`, `official/content-strategist`
  - Docker-compose examples for all 3 content agents
  - Content reviewer configured with Gemini via OpenRouter (`HARNESS_PROVIDER=pi`)
- Template defaults applied during worker registration (#159)
  - Templates can now set `name`, `role`, `capabilities`, `maxTasks`, and `isLead` as fallback defaults
  - Template fetched before registration so defaults apply to the registration call itself
- Archil FUSE mount support for persistent workspace storage (#166, #168, #169)
  - `archil` CLI installed in both API and worker Docker images
  - FUSE3 and libfuse2 packages added to Docker images
  - Entrypoint-based mount logic for R2-backed persistent disks
  - Removed `VOLUME` directives for `/workspace/shared` and `/workspace/personal` to allow FUSE mounts
- Contribution guidelines (CONTRIBUTING.md) with templates linked in docs and landing page (#158)
- Templates registry for agent workers (#155, #156)
  - 6 official templates: lead, coder, researcher, reviewer, tester, forward-deployed-engineer
  - Templates UI (Next.js) with gallery, detail pages, and interactive docker-compose builder
  - `TEMPLATE_ID` env var for initial profile fetching on first boot (e.g., `official/coder`)
  - `TEMPLATE_REGISTRY_URL` env var for custom registry endpoints
  - Template idempotency: existing profile fields are never overwritten
  - GitHub issue/PR templates for community template submissions
- GitLab integration with Provider Adapter Pattern (#153)
  - `POST /api/gitlab/webhook` route with timing-safe secret verification
  - Handlers for merge_request, issue, note (comments), and pipeline events
  - Bot mention detection via `GITLAB_BOT_NAME` env var
  - GitLab trigger events for workflow engine (`gitlab.merge_request.*`, `gitlab.issue.*`, etc.)
  - `glab` CLI installed in worker Docker image
  - VCS provider detection for automatic `gh`/`glab`/`git` clone selection
  - New env vars: `GITLAB_TOKEN`, `GITLAB_URL`, `GITLAB_WEBHOOK_SECRET`, `GITLAB_BOT_NAME`, `GITLAB_EMAIL`, `GITLAB_NAME`
- ProviderAdapter abstraction with pi-mono support (#151)
  - `ProviderAdapter` interface decouples the runner from Claude CLI
  - `ClaudeAdapter` extracted from monolithic runner (~600 lines)
  - `PiMonoAdapter` with MCP tool discovery, event normalization, and cost tracking
  - All 6 swarm hook events mapped to pi-mono extension handlers
  - Selected via `HARNESS_PROVIDER=claude|pi` env var
  - Docker multi-provider support in Dockerfile.worker and entrypoint

### Changed
- API data disk switched from Archil FUSE to Fly volume for reliability
- Shared disk uses exclusive Archil mounts with `--force` for stale delegation recovery
- Template fetching refactored to run before agent registration (cached and reused for identity files)
- Docker workspace volumes replaced with FUSE mount points for Archil compatibility

### Fixed
- Thread follow-ups now route correctly after task completion — `getAgentWorkingOnThread` checks all statuses (#177)
- Docker entrypoint runs as root for FUSE mounts, then drops to worker user via `gosu` before exec
- Archil FUSE mount fixes: read-write mounts, per-agent subdirectory checkout, POSIX signal names in entrypoint, shared flag for mount calls
- `dir` validation added to MCP tool schemas with inner type cast fix
- Workspace `mkdir` made non-fatal for read-only Archil mounts
- VOLUME directives removed from Dockerfile.worker to unblock FUSE mounts on Fly.io

### Changed
- Memory system enhancements (#148)
  - Epic-linked task completions auto-promote to swarm scope (visible to all workers)
  - `inject-learning` creates swarm-scoped memories
  - Mandatory `memory-search` directive in base prompt
  - Follow-up tasks include epic context (goal, plan, progress, nextSteps)
  - Server-side memory injection enriched with epic name/goal and recent task summaries
  - New `nextSteps` column on epics (migration 005)
- Base prompt updated with VCS CLI comparison table (gh vs glab)
- DB migration 006: renames `github*` columns to `vcs*`, adds `vcsProvider` column

### Fixed
- Prevent duplicate review tasks and fix PR Lifecycle workflow (#150)
  - Dedup guard for review task creation
  - Action filtering fixes in webhook handlers
  - Webhook enrichment improvements

- Workflow automation engine with DAG-based node execution (#142)
  - Trigger nodes: task created/completed, GitHub events, Slack messages, email, webhooks
  - Condition nodes: property-match, code-match (sandboxed JS), LLM-classify
  - Action nodes: create-task, send-message, delegate-to-agent
  - Template interpolation with `{{variable}}` syntax in node configs
  - Async node support with pause/resume for long-running actions
  - Stuck run recovery and retry-from-failure support
  - 9 MCP tools for workflow CRUD, triggering, and run management
  - REST API endpoints for workflows and runs
- Workflows UI with React Flow graph visualization (#144)
  - Interactive DAG visualization with dagre auto-layout
  - Custom node components (TriggerNode, ConditionNode, ActionNode) with status overlays
  - Workflow runs table with execution status tracking
  - Step detail drill-down panel
  - Workflows section in dashboard sidebar under Operations
- E2E workflow test with Docker worker integration
- Database migration system with numbered `.sql` files and incremental runner (#133)
- Lightweight code-level heartbeat module for swarm triage without spinning up Claude sessions (#124)
  - 3-tier approach: preflight gate, code-level triage, Claude escalation
  - Auto-assignment of pool tasks to idle workers
  - Stall detection for in-progress tasks
  - Worker health status correction
  - Configurable via `HEARTBEAT_*` environment variables

### Changed
- Migrated inline `try { ALTER TABLE } catch {}` schema blocks to `src/be/migrations/` folder

### Fixed
- `property-match` workflow node crash when config uses flat format (`property`/`operator`/`value`) instead of `conditions` array (#146)
- API migration Dockerfile fix for workflow schema

## [1.43.0] - 2026-03-12

### Added
- Slack thread follow-up routing — @mentions in threads route directly to the worker already active in that thread, bypassing lead delegation
- Additive Slack buffer (`ADDITIVE_SLACK=true`) — non-mention thread replies are debounced and batched into a single follow-up task with dependency chaining
- `!now` command for instant buffer flush without dependency chaining
- `HEURISTICS.md` documenting all Slack routing rules and buffering behavior
- `reactions:write` Slack scope for visual buffer feedback (:eyes:, :heavy_plus_sign:, :zap:)

### Changed
- Eliminated inbox message system — all Slack and AgentMail messages now route directly as tasks
- Leads poll for tasks like workers (removed poll-task lead block)
- Child tasks auto-inherit Slack/AgentMail metadata from parent tasks
- Removed `inbox-delegate` and `get-inbox-message` MCP tools
- Removed fuzzy name matching from Slack router (replaced by task-based routing)

### Fixed
- AgentMail sender domain filter now correctly handles "Name \<email\>" format

## [1.36.0] - 2026-03-06

### Added
- One-time (delayed) scheduled tasks alongside recurring schedules
  - New `scheduleType` field: `recurring` (default) or `one_time`
  - `create-schedule` accepts `delayMs` (relative delay) or `runAt` (absolute ISO datetime) for one-time schedules
  - One-time schedules auto-disable after execution
  - `list-schedules` hides completed one-time schedules by default (`hideCompleted`)
  - UI shows type badges (amber=one-time, emerald=recurring)
- AgentMail webhook domain filters: `AGENTMAIL_INBOX_DOMAIN_FILTER` and `AGENTMAIL_SENDER_DOMAIN_FILTER` env vars to filter incoming webhooks by inbox and sender domain

### Changed
- Docker worker improvements: streamlined `Dockerfile.worker` and `docker-entrypoint.sh`

## [1.35.2] - 2026-03-05

### Fixed
- Avoid duplicate heartbeat triage task creation for the same stalled task set
- Run stale heartbeat resource cleanup even when preflight triage gate bails

## [1.35.1] - 2026-03-05

### Fixed
- Use unique port variables per service in `docker-compose.example.yml` to avoid conflicts (#137)
- Clarified that port variables are examples and that isolated network namespaces can share ports

### Changed
- Added internal cross-links across docs pages and blog/examples navigation (#135)
- Added canonical URLs and JSON-LD structured data to docs pages

## [1.34.0] - 2026-03-04

### Added
- Task cost tracking and display in task details page (#131)
- Schedule and epic HTTP API endpoints for CRUD operations
- Exhaustive HTTP API integration test suite (#132)
- `claude-context-mode` as default context management plugin for workers (#125)
- Base prompt test coverage

### Changed
- Refactored monolithic `src/http.ts` into modular route handlers under `src/http/` (#132)
- Abstracted route matching into `matchRoute` utility with dedicated tests
- Converted handler dispatch to registry-based for-loop pattern
- Improved system prompt assembly in `base-prompt.ts`

### Fixed
- Context-mode marketplace plugin ID in install command (#130)
- Lint warnings and type errors across HTTP route handlers

## [1.32.0] - 2026-03-03

### Added
- Model control per task, schedule, and global override — `model` parameter (`haiku`/`sonnet`/`opus`) on `send-task`, `task-action`, `create-schedule`, and `update-schedule` (#127)
- Schedule-to-task linking via `scheduleId` — tasks created by schedules have a direct back-reference and `get-tasks` supports filtering by `scheduleId` (#127)
- Multi-credential support — `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` accept comma-separated values for load balancing across subscriptions (#119)
- `ANTHROPIC_API_KEY` as alternative credential to `CLAUDE_CODE_OAUTH_TOKEN`
- x402 payments guide page and environment variables reference in documentation site

## [1.31.0] - 2026-02-28

### Added
- x402 payment capability for agents — automatic USDC micropayments for x402-gated APIs (#108)
- Dual signer support: Openfort (managed wallet in TEE) and viem (raw private key)
- Openfort backend wallet signer with v-value normalization for USDC settlement
- x402 CLI for testing payments (`check`, `fetch`, `status` commands)
- Spending tracker with per-request and daily limits
- Real testnet E2E tests with x402.org facilitator on Base Sepolia
- Landing site: x402 example page, blog section with Openfort hackathon post and swarm metrics post

### Fixed
- Openfort signature v-value normalization (v=0/1 to v=27/28) for on-chain USDC settlement
- Network chain passthrough to Openfort signer (was hardcoded to baseSepolia)

## [1.30.1] - 2026-02-28

### Added
- Agent `lastActivityAt` timestamp for stall detection (#105)
- Slack attachment handling — voice memos, images, and file uploads are now processed as messages (#103)
- `includeHeartbeat` filter for `get-tasks` — heartbeat/system tasks are excluded by default (#102)
- Tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`) on all 36 MCP tools for improved Tool Search discoverability (#95)

### Changed
- Pinned Dockerfile builder to `bun:1.3.9` for reproducible builds
- Dockerfile improvements: `pipefail`, consolidated `RUN` layers, `--no-install-recommends` for Node.js and GitHub CLI
- Removed `cc-ai-tracker` from worker image agent tools
- README optimized for GitHub star conversion: badges, hero, issue/PR templates (#104)

## [1.28.1] - 2026-02-27

### Added
- Fumadocs documentation site at docs.agent-swarm.dev (18 pages across architecture, concepts, guides, and reference sections)
- Agent-swarm.dev landing page
- Agent artifacts feature via localtunnel — SDK, CLI command, `/artifacts` skill, and Docker support
- Depot build system for Docker images
- Slack offline message queuing — @mentions when no agents are online are now queued as tasks
- `AGENTMAIL_DISABLE` env var to skip AgentMail integration

### Changed
- Server-side aggregation for usage pages (performance improvement)
- Removed old `ui/` directory in favor of `new-ui/`

### Fixed
- Usage pages performance issues (5 review fixes: full table scan, SQL parameterization, useMemo deps, groupBy validation, test coverage)
- CI path filtering to skip workflows for docs-site and landing directory changes

## [1.28.0] - 2026-02-17

### Added
- New dashboard UI ("Mission Control" theme) with AG Grid, command palette, and dark mode
  - Phase 1-6: project scaffolding, app shell, config page, agents/tasks/epics pages, chat/schedules/usage pages, polish
- Comprehensive env vars reference and agent configuration docs
- Active sessions table for lead concurrency tracking
- Concurrent context endpoint for lead session awareness
- Task deduplication guard to prevent concurrent lead duplicates
- Workers wake on in-app chat @mentions
- Delete-channel MCP tool (lead-only)

### Changed
- README and docs cleaned up for public launch
- Polished env examples and DEPLOYMENT.md

### Fixed
- New UI: CSS vars instead of hardcoded oklch in charts
- New UI: swapped theme and sidebar active state
- New UI: stale config dialog, chat URL params; removed dead code
- Zombie task revival — prevent completed tasks from being revived
- Task pool claiming made atomic to prevent race conditions

## [1.25.0] - 2026-02-07

### Added
- Agent self-improvement mechanisms (7 proposals implemented)
- Follow-up task creation for lead on worker task completion
- `/internal/reload-config` endpoint and config loader extraction
- Session error tracking with meaningful error reporting for failed worker sessions

### Fixed
- Graceful fallback when session resume fails with stale session ID
- Lead task completion polling prioritization and increased concurrency
- Slack initialized flag reset on stop
- AgentMail `from_` type fix

## [1.21.0] - 2026-01-28

### Added
- MCP tools for swarm config management and server config injection
- AgentMail webhook support
- Persistent memory system with vector search
- Centralized repo management
- Persistent setup scripts and TOOLS.md for agents
- Soul/identity editors in UI profile modal
- Session attachment with `--resume` logic in runner for session continuity

### Fixed
- Permanent notification loss from mark-before-process race
- 404 handling in task finalization
- Config upsert with NULL scopeId for global config

## [1.16.3] - 2026-01-14

### Added
- Epics feature for project-level task organization
- Lead-only authorization for epic tools
- Slack user filtering by email domain and user ID whitelist
- Scheduled tasks feature (cron-based recurring task automation)

### Fixed
- Task totals to show absolute counts

## [1.15.8] - 2026-01-07

_Initial tracked version. Earlier changes are not included in this changelog._
