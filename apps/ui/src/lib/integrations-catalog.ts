// Integrations catalog: single source of truth for the Integrations UI.
//
// Each `IntegrationDef` describes a third-party integration: its human-facing
// metadata, the `swarm_config` global rows it maps to, and any special flow
// (Linear OAuth, Codex CLI) that needs custom UI.
//
// Reserved keys (`API_KEY`, `SECRETS_ENCRYPTION_KEY`) are intentionally NOT
// listed here: they're rejected server-side by `swarm-config-guard.ts` and
// must never be stored in `swarm_config`.
//
// See plan: thoughts/taras/plans/2026-04-21-integrations-ui.md (Phase 1).

import {
  baseUrlEnvVar,
  type OpenAICompatibleProviderId,
  openAICompatibleProviders,
} from "@desplega/model-catalog";
import type { ProviderIconKey } from "./agent-runtime-models";
import { TRANSCRIPTION_PRESENCE_KEYS, TRANSCRIPTION_PROVIDERS } from "./transcription-status";

export type IntegrationFieldType = "text" | "password" | "textarea" | "select" | "boolean";

export interface IntegrationField {
  /** swarm_config key (e.g. "SLACK_BOT_TOKEN"). */
  key: string;
  label: string;
  type: IntegrationFieldType;
  required?: boolean;
  isSecret?: boolean;
  /** The API reports presence but never returns the persisted row or value. */
  writeOnly?: boolean;
  placeholder?: string;
  helpText?: string;
  /** A warning about access, cost or data loss: shown on the page, not in the tooltip. */
  helpOnPage?: true;
  /** Options for `type: "select"`. */
  options?: { value: string; label: string }[];
  /** Collapsed under "Advanced" by default. */
  advanced?: boolean;
  default?: string;
  /**
   * A credential pool (`CREDENTIAL_POOL_VARS` on the API). The field renders
   * `PoolKeysList`, which adds and removes one key at a time, outside the
   * page Save and Clear.
   */
  credentialPool?: boolean;
  /** Shows restart hint when true. */
  affectsRestart?: boolean;
  /** Other env keys accepted in place of `key` (e.g. `HELMCODE_API_NAN` for NaN). */
  aliasKeys?: string[];
}

/**
 * A credential set accepted in place of the required fields, such as GitHub
 * App mode instead of a personal access token. Status is `configured` when
 * every key of one alternative is present.
 */
export interface IntegrationAlternative {
  id: string;
  label: string;
  /** Config keys. A key that ends with `*` matches every global key with that prefix. */
  keys: string[];
}

export interface IntegrationConfigGroup {
  id: string;
  title: string;
  description?: string;
  docsUrl?: string;
  fields: IntegrationField[];
}

export type IntegrationCategory =
  | "comm"
  | "issues"
  | "crm"
  | "llm"
  | "observability"
  | "payments"
  | "email"
  | "other";

/** The Connect page that lists a category: channels, AI providers, or tools. */
export function connectPagePath(category: IntegrationCategory): string {
  if (category === "comm") return "/integrations/channels";
  if (category === "llm") return "/integrations/ai";
  return "/integrations/tools";
}

/** The name of `connectPagePath(category)`, as the sidebar shows it. */
export function connectPageTitle(category: IntegrationCategory): string {
  if (category === "comm") return "Channels";
  if (category === "llm") return "AI providers";
  return "Tools";
}

/** Integrations whose overview is a tab of Connect › AI providers. */
const AI_TAB_OF: Record<string, string> = {
  memory: "?tab=embeddings",
  transcription: "?tab=transcription",
};

/**
 * Routes whose URL prefix differs from the sidebar item that owns them
 * (for example `/workflow-runs/:id` belongs to Workflows, and `/people`
 * renders inside Settings).
 */
const NAV_PATH_PREFIXES: readonly [prefix: string, target: string][] = [
  ["/workflow-runs", "/workflows"],
  ["/script-runs", "/scripts"],
  ["/people", "/settings"],
  ["/templates", "/settings"],
  ["/repos", "/settings"],
];

function matchesPathPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * The path the sidebar highlights for `pathname`: an integration's own page
 * (`/integrations/slack`) counts as the Connect page that lists it, and nested
 * or standalone routes map back to the top-level sidebar section that owns them.
 */
export function navActivePath(pathname: string): string {
  const match = /^\/integrations\/([^/]+)\/?$/.exec(pathname);
  const def = match ? INTEGRATIONS.find((item) => item.id === match[1]) : undefined;
  if (def) return connectPagePath(def.category);
  const alias = NAV_PATH_PREFIXES.find(([prefix]) => matchesPathPrefix(pathname, prefix));
  return alias ? alias[1] : pathname;
}

/** The Connect page (and tab) that lists one integration. */
export function connectPageHref(def: { id: string; category: IntegrationCategory }): string {
  return `${connectPagePath(def.category)}${AI_TAB_OF[def.id] ?? ""}`;
}

export type IntegrationSpecialFlow =
  | "linear-oauth"
  | "jira-oauth"
  | "codex-cli"
  | "claude-managed-cli"
  | "memory-embeddings"
  | "signoz"
  | "chat-sdk"
  | "transcription";

/** Which agent role(s) the swarm needs to have a given skill installed on. */
export type AgentRole = "lead" | "worker";

/**
 * Where a recommended skill lives.
 *
 * - `'swarm-registry'`: already published in the swarm skills registry
 *   (installable from /settings/skills, resolvable by name in the `skills` DB table).
 * - `'template'`: checked in under `templates/skills/<name>/SKILL.md` in the
 *   agent-swarm repo. Installable via `skill-install-remote` using the
 *   `templateRepo` + `templatePath` fields on the entry.
 */
export type SkillSource = "swarm-registry" | "template";

export interface RecommendedSkill {
  /** Canonical name: matches the `name` column in the swarm skills registry. */
  name: string;
  /** Where this skill lives (see {@link SkillSource}). */
  source: SkillSource;
  /** Agent roles that need the skill installed for this integration to work end-to-end. */
  roles: AgentRole[];
  /** One-liner shown beside the skill explaining why it's needed. */
  reason?: string;
  /**
   * GitHub repo slug (`owner/repo`) hosting the SKILL.md.
   * Only set when `source === 'template'`.
   * Passed directly to `skill-install-remote` as `sourceRepo`.
   */
  templateRepo?: string;
  /**
   * Path inside `templateRepo` that contains `SKILL.md`.
   * Only set when `source === 'template'`.
   * Passed directly to `skill-install-remote` as `sourcePath`.
   */
  templatePath?: string;
  /**
   * When true, the skill is automatically installed (via `skill-install-remote`)
   * as part of integration setup, so the operator doesn't need to visit
   * /settings/skills to install it manually.
   * Only meaningful when `source === 'template'` and `templateRepo` is set.
   */
  installOnSetup?: boolean;
}

export interface IntegrationDef {
  /** URL slug (kebab-case). Must be unique. */
  id: string;
  name: string;
  description: string;
  category: IntegrationCategory;
  /** Maps to a lucide-react icon name at render time. */
  iconKey: string;
  /** Optional monochrome brand mark (tinted with the text colour). Falls back to iconKey when unset. */
  logoSrc?: string;
  /** Optional full-colour logo image (a PNG or multi-colour SVG). Wins over `logoSrc`. */
  logoImg?: string;
  /**
   * Optional `ProviderIcon` glyph (an original drawing, not a vendor mark).
   * Wins over `logoSrc` and `iconKey` when set.
   */
  providerIconKey?: ProviderIconKey;
  /** External docs URL or in-repo docs path. */
  docsUrl: string;
  fields: IntegrationField[];
  /** Optional grouped field layout for integrations with multiple harness modes. */
  configGroups?: IntegrationConfigGroup[];
  /** Env var that disables the integration (e.g. "SLACK_DISABLE"). */
  disableKey?: string;
  /** Changes require API server restart to take effect. */
  restartRequired?: boolean;
  /**
   * Custom section rendered above the generic field form. Its component, and
   * whether the generic form stays shown, moves under Advanced, or is replaced,
   * live in `SPECIAL_FLOWS` (components/integrations/special-flows.tsx).
   */
  specialFlow?: IntegrationSpecialFlow;
  /**
   * Skills recommended alongside this integration. Env-var configuration is
   * not always enough: some integrations depend on procedural knowledge (a
   * skill) installed on a specific agent role. Each entry declares where the
   * skill lives so the operator knows how to get it.
   */
  recommendedSkills?: RecommendedSkill[];
  /**
   * Env keys outside `fields` whose presence feeds this integration's status,
   * such as another integration's API key it reuses.
   */
  presenceKeys?: readonly string[];
  /** Credential sets accepted in place of the required fields. */
  alternatives?: IntegrationAlternative[];
}

export function getIntegrationFields(def: IntegrationDef): IntegrationField[] {
  const groups = def.configGroups ?? [];
  if (groups.length === 0) return def.fields;

  const seen = new Set<string>();
  const fields: IntegrationField[] = [];
  for (const field of groups.flatMap((group) => group.fields)) {
    if (seen.has(field.key)) continue;
    seen.add(field.key);
    fields.push(field);
  }
  return fields;
}

/**
 * Every env key whose presence can feed this integration's status: field keys
 * and their aliases, alternative keys, `presenceKeys` and the disable key.
 */
export function getPresenceKeys(def: IntegrationDef): string[] {
  const keys = new Set<string>();
  for (const field of getIntegrationFields(def)) {
    keys.add(field.key);
    for (const alias of field.aliasKeys ?? []) keys.add(alias);
  }
  for (const alternative of def.alternatives ?? []) {
    for (const key of alternative.keys) if (!key.endsWith("*")) keys.add(key);
  }
  for (const key of def.presenceKeys ?? []) keys.add(key);
  if (def.disableKey) keys.add(def.disableKey);
  return Array.from(keys);
}

/**
 * The catalog field for a swarm_config key and the integration it belongs to,
 * or null. Used by HITL `config` questions for the label, help text,
 * placeholder and docs link.
 */
export function findCatalogField(
  key: string,
): { field: IntegrationField; integration: IntegrationDef } | null {
  for (const integration of INTEGRATIONS) {
    const field = getIntegrationFields(integration).find((candidate) => candidate.key === key);
    if (field) return { field, integration };
  }
  return null;
}

/** Docs section that covers every OpenAI-compatible registry provider. */
const OPENAI_COMPATIBLE_DOCS_URL =
  "https://docs.agent-swarm.dev/docs/guides/harness-configuration#nan-and-helmcode";

/**
 * One integration card per OpenAI-compatible registry provider
 * (`@desplega/model-catalog`): its key (a credential pool) and its optional
 * `<ID>_BASE_URL`. No restart: pi and opencode read both from the per-task
 * env the runner fetches before each task, so a saved value applies on the
 * next task.
 */
function openAICompatibleIntegrations(): IntegrationDef[] {
  return openAICompatibleProviders().map((p) => {
    const aliases =
      p.aliasEnvVars.length > 0 ? ` ${p.aliasEnvVars.join(" and ")} is accepted as an alias.` : "";
    return {
      id: p.id,
      name: p.displayName,
      description: p.description,
      category: "llm",
      iconKey: "route",
      providerIconKey: p.id as OpenAICompatibleProviderId,
      docsUrl: OPENAI_COMPATIBLE_DOCS_URL,
      restartRequired: false,
      fields: [
        {
          key: p.envVar,
          label: "API key",
          type: "password",
          required: true,
          isSecret: true,
          placeholder: "sk-...",
          helpText: `${p.displayName} API key for \`${p.id}/<model>\` on pi and opencode.${aliases}${
            p.keyNote ? ` ${p.keyNote}` : ""
          } Agents rotate across the keys.`,
          credentialPool: true,
          aliasKeys: [...p.aliasEnvVars],
        },
        // A locked provider has one endpoint: no field, so no wrong URL to type.
        ...(p.baseUrlLocked
          ? []
          : [
              {
                key: baseUrlEnvVar(p),
                label: "Base URL",
                type: "text" as const,
                isSecret: false,
                placeholder: p.baseUrl,
                helpText: `OpenAI-compatible API root. Leave blank for ${p.baseUrl}.`,
                advanced: true,
              },
            ]),
      ],
    };
  });
}

export const INTEGRATIONS: IntegrationDef[] = [
  // ---------------------------------------------------------------- Slack
  {
    id: "slack",
    name: "Slack",
    description: "Chat with the swarm from Slack: assign tasks, get alerts, follow-up in threads.",
    category: "comm",
    iconKey: "message-square",
    logoSrc: "/integration-logos/slack.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/slack",
    disableKey: "SLACK_DISABLE",
    restartRequired: true,
    fields: [
      {
        key: "SLACK_MODE",
        label: "Transport",
        type: "select",
        default: "socket",
        options: [
          { value: "socket", label: "Socket Mode" },
          { value: "http", label: "HTTP" },
        ],
        helpText:
          "HTTP requires a bot token and signing secret. Set the Events API, interactivity, and slash-command request URLs to /api/integrations/slack/events on your API server.",
      },
      {
        key: "SLACK_BOT_TOKEN",
        label: "Bot token",
        type: "password",
        required: true,
        isSecret: true,
        placeholder: "xoxb-...",
        helpText: "OAuth bot token from your Slack app's OAuth & Permissions page.",
        affectsRestart: true,
      },
      {
        key: "SLACK_APP_TOKEN",
        label: "App-level token (required for Socket Mode)",
        type: "password",
        isSecret: true,
        placeholder: "xapp-...",
        helpText: "App-level token with `connections:write` scope, used for Socket Mode.",
        affectsRestart: true,
      },
      {
        key: "SLACK_SIGNING_SECRET",
        label: "Signing secret",
        type: "password",
        isSecret: true,
        writeOnly: true,
        helpText:
          "Only required for HTTP events. Socket Mode (the default) doesn't use it. Found under Basic Information → App Credentials.",
        affectsRestart: true,
      },
      {
        key: "SLACK_ALERTS_CHANNEL",
        label: "Alerts channel",
        type: "text",
        placeholder: "#swarm-alerts or C0123456789",
        helpText: "Channel to post system-level alerts to. Accepts either `#name` or a channel ID.",
      },
      {
        key: "SLACK_ALLOWED_EMAIL_DOMAINS",
        label: "Allowed email domains",
        type: "text",
        advanced: true,
        placeholder: "example.com,other.com",
        helpText: "Comma-separated list of email domains permitted to interact with the bot.",
      },
      {
        key: "SLACK_ALLOWED_USER_IDS",
        label: "Allowed user IDs",
        type: "text",
        advanced: true,
        placeholder: "U0123,U0456",
        helpText: "Comma-separated Slack user IDs allowed to interact.",
      },
      {
        key: "SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION",
        label: "Require mention for thread follow-ups",
        type: "boolean",
        advanced: true,
        helpText: "When true, the bot only responds to in-thread follow-ups that @mention it.",
      },
      {
        key: "SLACK_THREAD_WAKE_ON_ANY_MESSAGE",
        label: "Wake on thread replies to other users",
        type: "boolean",
        advanced: true,
        helpText:
          "When true, in-thread replies that @mention another user (and not the bot) still count as follow-ups.",
      },
      {
        key: "ADDITIVE_SLACK",
        label: "Additive Slack mode",
        type: "boolean",
        advanced: true,
        helpText:
          "Combine multiple Slack messages within a short window into a single task input. On by default.",
      },
      {
        key: "ADDITIVE_SLACK_BUFFER_MS",
        label: "Additive buffer (ms)",
        type: "text",
        advanced: true,
        placeholder: "5000",
        helpText: "How long to wait before flushing an additive Slack buffer (milliseconds).",
      },
    ],
  },

  // -------------------------------------------------------- Kapso (WhatsApp)
  {
    id: "kapso",
    name: "Kapso (WhatsApp)",
    description:
      "Chat with the swarm over WhatsApp via Kapso: inbound messages become tasks, agents reply in-thread.",
    category: "comm",
    iconKey: "message-circle",
    logoSrc: "/integration-logos/whatsapp.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/kapso",
    recommendedSkills: [
      {
        name: "kapso-whatsapp",
        source: "template",
        templateRepo: "desplega-ai/agent-swarm",
        templatePath: "templates/skills/kapso-whatsapp",
        roles: ["lead", "worker"],
        reason:
          "Canonical recipes for WhatsApp beyond plain text send/reply (templates, media, reactions, typing, signature verify, contact resolution). The MCP tools only cover the common text path.",
        installOnSetup: true,
      },
    ],
    fields: [
      {
        key: "KAPSO_API_KEY",
        label: "API key",
        type: "password",
        required: true,
        isSecret: true,
        helpText:
          "Kapso API key used to send WhatsApp messages (read by the kapso-whatsapp skill). Find it in your Kapso dashboard.",
      },
      {
        key: "KAPSO_PHONE_NUMBER_ID",
        label: "Phone number ID",
        type: "text",
        required: true,
        placeholder: "123456789012345",
        helpText: "WhatsApp Business phone number ID the swarm sends from (from Kapso).",
      },
      {
        key: "KAPSO_WEBHOOK_HMAC_SECRET",
        label: "Webhook HMAC secret",
        type: "password",
        isSecret: true,
        helpText:
          "Shared secret Kapso signs inbound webhooks with (sent as the `X-Webhook-Signature` header, raw hex). Reference it from your inbound workflow's webhook trigger to verify deliveries.",
      },
      {
        key: "KAPSO_API_BASE_URL",
        label: "API base URL",
        type: "text",
        advanced: true,
        placeholder: "https://api.kapso.ai",
        helpText: "Override the Kapso API base URL. Leave blank to use https://api.kapso.ai.",
      },
    ],
  },

  // ------------------------------------------- Chat SDK (Telegram, Slack, ...)
  {
    id: "chat-sdk",
    name: "Chat SDK",
    description:
      "Chat with the swarm on Telegram, Slack, Discord, Microsoft Teams, or Rocket.Chat. Mentions and DMs become tasks, results post back to the thread. Agents use the built-in chat-sdk skill (no install).",
    category: "comm",
    iconKey: "message-square",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/chat-sdk",
    specialFlow: "chat-sdk",
    // No recommendedSkills: the chat-sdk skill is seeded for every agent.
    fields: [
      {
        key: "CHAT_SDK_ENABLED",
        label: "Enabled",
        type: "boolean",
        helpText: "Start the Chat SDK channel. A change applies within a few seconds.",
      },
      {
        key: "CHAT_SDK_ADAPTERS",
        label: "Adapters (JSON)",
        type: "textarea",
        advanced: true,
        placeholder:
          '{"telegram":{"botToken":{"$config":"CHAT_SDK_TELEGRAM_BOT_TOKEN"},"secretToken":{"$config":"CHAT_SDK_TELEGRAM_SECRET_TOKEN"},"mode":"webhook"}}',
        helpText:
          'One entry per adapter (telegram, slack, discord, teams). Reference secrets as {"$config": "KEY"}, where KEY is a global swarm_config row. Saving replaces the whole object.',
        helpOnPage: true,
      },
    ],
  },

  // --------------------------------------------------------------- GitHub
  {
    id: "github",
    name: "GitHub",
    description:
      "React to issues/PRs, run CI, open PRs from agents. Defaults to PAT mode; App mode available under Advanced. For GitHub Enterprise Server, set GITHUB_URL (and optionally GITHUB_API_URL) in the deployment env; they are not editable here.",
    category: "issues",
    iconKey: "github",
    logoSrc: "/integration-logos/github.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/github",
    disableKey: "GITHUB_DISABLE",
    restartRequired: true,
    alternatives: [
      { id: "github-app", label: "GitHub App", keys: ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"] },
    ],
    fields: [
      {
        key: "GITHUB_TOKEN",
        label: "Personal access token",
        type: "password",
        required: true,
        isSecret: true,
        placeholder: "ghp_... or github_pat_...",
        helpText: "Used by workers to clone repos and push commits. Scopes: `repo`, `workflow`.",
        affectsRestart: true,
      },
      {
        key: "GITHUB_WEBHOOK_SECRET",
        label: "Webhook secret",
        type: "password",
        required: true,
        isSecret: true,
        helpText: "Secret configured on your GitHub webhook. Verifies incoming payloads.",
        affectsRestart: true,
      },
      {
        key: "GITHUB_EMAIL",
        label: "Commit author email",
        type: "text",
        required: true,
        placeholder: "swarm@example.com",
        helpText: "Used as `user.email` when the swarm commits code.",
      },
      {
        key: "GITHUB_NAME",
        label: "Commit author name",
        type: "text",
        required: true,
        placeholder: "Agent Swarm",
        helpText: "Used as `user.name` when the swarm commits code.",
      },
      {
        key: "GITHUB_APP_ID",
        label: "GitHub App ID",
        type: "text",
        advanced: true,
        helpText:
          "For App-mode authentication (recommended in production). Found in the App settings URL.",
        affectsRestart: true,
      },
      {
        key: "GITHUB_APP_PRIVATE_KEY",
        label: "GitHub App private key",
        type: "textarea",
        advanced: true,
        isSecret: true,
        placeholder: "-----BEGIN RSA PRIVATE KEY-----\n...",
        helpText:
          "PEM-encoded private key for the GitHub App. Paste including the BEGIN/END lines.",
        affectsRestart: true,
      },
      {
        key: "GITHUB_BOT_NAME",
        label: "Bot name",
        type: "text",
        advanced: true,
        helpText: "Display name the bot appears as in GitHub (App-mode bot login).",
      },
      {
        key: "GITHUB_BOT_ALIASES",
        label: "Bot aliases",
        type: "text",
        advanced: true,
        placeholder: "swarm,agent",
        helpText: "Comma-separated aliases the bot also responds to in issue/PR mentions.",
      },
      {
        key: "GITHUB_EVENT_LABELS",
        label: "Event labels",
        type: "text",
        advanced: true,
        placeholder: "agent-swarm,auto",
        helpText: "Comma-separated labels that trigger swarm handling on issues/PRs.",
      },
    ],
  },

  {
    id: "forgejo",
    name: "Forgejo",
    description:
      "Connect a self-hosted repository and create review tasks from issues and pull requests.",
    category: "issues",
    iconKey: "git-merge",
    logoSrc: "/integration-logos/forgejo.svg",
    docsUrl: "https://forgejo.org/docs/latest/user/api/usage/",
    disableKey: "FORGEJO_DISABLE",
    fields: [
      {
        key: "FORGEJO_URL",
        label: "Server URL",
        type: "text",
        required: true,
        placeholder: "https://git.example.org",
        helpText: "Must match FORGEJO_ALLOWED_ORIGIN on the API.",
      },
      {
        key: "FORGEJO_REPO",
        label: "Repository",
        type: "text",
        required: true,
        placeholder: "owner/repo",
      },
      {
        key: "FORGEJO_TOKEN",
        label: "Personal access token",
        type: "password",
        required: true,
        isSecret: true,
        writeOnly: true,
      },
      {
        key: "FORGEJO_WEBHOOK_SECRET",
        label: "Webhook secret (optional)",
        type: "password",
        isSecret: true,
        writeOnly: true,
      },
    ],
  },
  // --------------------------------------------------------------- GitLab
  {
    id: "gitlab",
    name: "GitLab",
    description:
      "React to GitLab issues/MRs and push commits from agents. Supports self-hosted instances.",
    category: "issues",
    iconKey: "git-merge",
    logoSrc: "/integration-logos/gitlab.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/gitlab",
    disableKey: "GITLAB_DISABLE",
    restartRequired: true,
    fields: [
      {
        key: "GITLAB_TOKEN",
        label: "Personal access token",
        type: "password",
        required: true,
        isSecret: true,
        placeholder: "glpat-...",
        helpText:
          "Used by workers to clone repos and push commits. Scopes: `api`, `write_repository`.",
        affectsRestart: true,
      },
      {
        key: "GITLAB_WEBHOOK_SECRET",
        label: "Webhook secret",
        type: "password",
        required: true,
        isSecret: true,
        helpText: "Secret configured on your GitLab webhook. Verifies incoming payloads.",
        affectsRestart: true,
      },
      {
        key: "GITLAB_EMAIL",
        label: "Commit author email",
        type: "text",
        required: true,
        placeholder: "swarm@example.com",
        helpText: "Used as `user.email` when the swarm commits code.",
      },
      {
        key: "GITLAB_NAME",
        label: "Commit author name",
        type: "text",
        required: true,
        placeholder: "Agent Swarm",
        helpText: "Used as `user.name` when the swarm commits code.",
      },
      {
        key: "GITLAB_URL",
        label: "GitLab URL",
        type: "text",
        placeholder: "https://gitlab.com",
        helpText: "Override for self-hosted GitLab. Defaults to `https://gitlab.com`.",
      },
      {
        key: "GITLAB_BOT_NAME",
        label: "Bot name",
        type: "text",
        advanced: true,
        helpText: "Display name the bot appears as in GitLab comments.",
      },
    ],
  },

  // ------------------------------------------------------------ Bitbucket
  {
    id: "bitbucket",
    name: "Bitbucket",
    description:
      "React to Bitbucket Cloud pull request mentions and review requests, and push commits from agents.",
    category: "issues",
    iconKey: "git-merge",
    logoSrc: "/integration-logos/bitbucket.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/bitbucket",
    disableKey: "BITBUCKET_DISABLE",
    restartRequired: true,
    fields: [
      {
        key: "BITBUCKET_TOKEN",
        label: "API token",
        type: "password",
        required: true,
        isSecret: true,
        placeholder: "ATATT3x...",
        helpText:
          "Atlassian API token of the bot service account, or a workspace access token. Used for REST calls and worker git clone and push.",
        affectsRestart: true,
      },
      {
        key: "BITBUCKET_WEBHOOK_SECRET",
        label: "Webhook secret",
        type: "password",
        required: true,
        isSecret: true,
        helpText:
          "Secret configured on your Bitbucket webhook. Verifies the `X-Hub-Signature` of incoming payloads and enables the integration.",
        affectsRestart: true,
      },
      {
        key: "BITBUCKET_EMAIL",
        label: "Commit author email",
        type: "text",
        placeholder: "agent-swarm-bot@example.com",
        helpText:
          "Used as `user.email` on workers, only when no GitHub, GitLab, or Azure DevOps token is set.",
      },
      {
        key: "BITBUCKET_NAME",
        label: "Commit author name",
        type: "text",
        placeholder: "Agent Swarm Bot",
        helpText: "Used as `user.name` on workers, with the same rule as the email.",
      },
      {
        key: "BITBUCKET_BOT_NAME",
        label: "Bot name",
        type: "text",
        advanced: true,
        placeholder: "agent-swarm-bot",
        helpText: "Name matched by plain-text `@name` mentions. Defaults to `agent-swarm-bot`.",
      },
      {
        key: "BITBUCKET_BOT_ACCOUNT_ID",
        label: "Bot account ID",
        type: "text",
        advanced: true,
        placeholder: "557058:00000000-0000-0000-0000-000000000000",
        helpText:
          "The bot's Atlassian `account_id`. Resolved from the token by default; required with a workspace access token.",
      },
    ],
  },

  // --------------------------------------------------------------- Linear
  {
    id: "linear",
    name: "Linear",
    description:
      "Sync Linear issues to tasks, comment from agents, respond to mentions. Uses OAuth.",
    category: "issues",
    iconKey: "square-check-big",
    logoSrc: "/integration-logos/linear.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/linear",
    disableKey: "LINEAR_DISABLE",
    restartRequired: true,
    specialFlow: "linear-oauth",
    fields: [
      {
        key: "LINEAR_CLIENT_ID",
        label: "OAuth client ID",
        type: "text",
        required: true,
        helpText: "From your Linear OAuth application (Settings → API → OAuth applications).",
        affectsRestart: true,
      },
      {
        key: "LINEAR_CLIENT_SECRET",
        label: "OAuth client secret",
        type: "password",
        required: true,
        isSecret: true,
        helpText: "OAuth client secret paired with the client ID above.",
        affectsRestart: true,
      },
      {
        key: "LINEAR_SIGNING_SECRET",
        label: "Webhook signing secret",
        type: "password",
        required: true,
        isSecret: true,
        helpText: "Secret used to verify Linear webhook signatures.",
        affectsRestart: true,
      },
    ],
  },

  // ------------------------------------------------------------------ Jira
  {
    id: "jira",
    name: "Jira",
    description:
      "Sync Jira Cloud issues to tasks via OAuth 3LO. Inbound on assignee→bot or @-mention; outbound lifecycle comments back to the issue.",
    category: "issues",
    iconKey: "square-check-big",
    logoSrc: "/integration-logos/jira.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/jira",
    disableKey: "JIRA_DISABLE",
    restartRequired: true,
    specialFlow: "jira-oauth",
    fields: [
      {
        key: "JIRA_CLIENT_ID",
        label: "OAuth client ID",
        type: "text",
        required: true,
        helpText:
          "From your Atlassian OAuth 2.0 (3LO) app (developer.atlassian.com → My Apps → Settings).",
        affectsRestart: true,
      },
      {
        key: "JIRA_CLIENT_SECRET",
        label: "OAuth client secret",
        type: "password",
        required: true,
        isSecret: true,
        helpText: "OAuth client secret paired with the client ID above.",
        affectsRestart: true,
      },
      {
        key: "JIRA_WEBHOOK_TOKEN",
        label: "Webhook URL token",
        type: "password",
        required: true,
        isSecret: true,
        helpText:
          "High-entropy token embedded in the registered webhook URL (Atlassian doesn't HMAC-sign 3LO webhooks). Generate with `openssl rand -hex 32`.",
        helpOnPage: true,
        affectsRestart: true,
      },
      {
        key: "JIRA_REDIRECT_URI",
        label: "Custom redirect URI",
        type: "text",
        advanced: true,
        placeholder: "https://api.example.com/api/trackers/jira/callback",
        helpText:
          "Optional. Override the OAuth callback URL Atlassian redirects to after authorization. Leave blank to derive it from MCP_BASE_URL. Must match exactly what's registered in your Atlassian app.",
        affectsRestart: true,
      },
    ],
  },

  // ---------------------------------------------------------------- Attio
  {
    id: "attio",
    name: "Attio",
    description:
      "Connect agents to Attio CRM records, notes, tasks, lists, and pipeline workflows.",
    category: "crm",
    iconKey: "square-check-big",
    logoSrc: "/provider-logos/attio.svg",
    docsUrl: "https://docs.attio.com/docs/overview",
    restartRequired: true,
    recommendedSkills: [
      {
        name: "attio-interaction",
        source: "template",
        templateRepo: "desplega-ai/agent-swarm",
        templatePath: "templates/skills/attio-interaction",
        roles: ["lead", "worker"],
        reason:
          "Canonical recipes for Attio REST API v2 reads/writes, including record query, safe upsert, notes, tasks, lists, webhooks, and rate limits.",
        installOnSetup: true,
      },
    ],
    fields: [
      {
        key: "ATTIO_API_KEY",
        label: "API key",
        type: "password",
        required: true,
        isSecret: true,
        helpText:
          "Attio workspace access token used as the bearer token for Attio API calls. Generate one in Workspace settings -> Developers.",
        affectsRestart: true,
      },
    ],
  },

  // --------------------------------------------------------------- Sentry
  {
    id: "sentry",
    name: "Sentry",
    description: "Give agents access to Sentry issues and project info via the Sentry CLI.",
    category: "observability",
    iconKey: "activity",
    logoSrc: "/integration-logos/sentry.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/sentry",
    fields: [
      {
        key: "SENTRY_AUTH_TOKEN",
        label: "Auth token",
        type: "password",
        required: true,
        isSecret: true,
        helpText:
          "Sentry auth token with `project:read`, `event:read`. Used by the Sentry CLI inside workers.",
      },
      {
        key: "SENTRY_ORG",
        label: "Organization slug",
        type: "text",
        required: true,
        placeholder: "my-org",
        helpText: "Your Sentry organization slug (from the Sentry URL).",
      },
    ],
  },

  // --------------------------------------------------------------- SigNoz
  {
    id: "signoz",
    name: "SigNoz",
    description: "Investigate errors and slow requests with traces, logs, and metrics from SigNoz.",
    category: "observability",
    iconKey: "activity",
    logoImg: "/integration-logos/signoz.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/signoz",
    specialFlow: "signoz",
    fields: [],
  },

  // ------------------------------------------------------------ AgentMail
  {
    id: "agentmail",
    name: "AgentMail",
    description: "Receive email and reply from agents. Useful for customer-support-like flows.",
    category: "email",
    iconKey: "mail",
    logoImg: "/integration-logos/agentmail.png",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/agentmail",
    disableKey: "AGENTMAIL_DISABLE",
    restartRequired: true,
    recommendedSkills: [
      {
        name: "agentmail-sending",
        source: "template",
        templateRepo: "desplega-ai/agent-swarm",
        templatePath: "templates/skills/agentmail-sending",
        roles: ["lead"],
        reason:
          "Needed for agents to send/reply to email via AgentMail (the env keys alone only enable receive).",
        installOnSetup: true,
      },
    ],
    fields: [
      {
        key: "AGENTMAIL_API_KEY",
        label: "API key",
        type: "password",
        required: true,
        isSecret: true,
        helpText:
          "AgentMail API key for sending replies. Find it at https://agentmail.to under Inboxes → API keys (`am_us_inbox_…`).",
        affectsRestart: true,
      },
      {
        key: "AGENTMAIL_WEBHOOK_SECRET",
        label: "Webhook secret",
        type: "password",
        required: true,
        isSecret: true,
        helpText: "Secret used to verify incoming AgentMail webhook deliveries.",
        affectsRestart: true,
      },
      {
        key: "AGENTMAIL_INBOX_DOMAIN_FILTER",
        label: "Inbox filter",
        type: "text",
        advanced: true,
        placeholder: "bot@example.com,support.example.com",
        helpText:
          "Only process mail addressed to these inboxes. Comma-separated full addresses (exact match) or domains.",
      },
      {
        key: "AGENTMAIL_SENDER_DOMAIN_FILTER",
        label: "Sender filter",
        type: "text",
        advanced: true,
        placeholder: "me@gmail.com,example.com",
        helpText:
          "Only accept mail from these senders (allow-list). Comma-separated full addresses (exact match) or domains.",
      },
    ],
  },

  // --------------------------------------------------------------- Composio
  {
    id: "composio",
    name: "Composio",
    description:
      "Route agents to connected user accounts in Composio through the `x composio` CLI and `swarm_x` MCP tool.",
    category: "other",
    iconKey: "route",
    logoImg: "/integration-logos/composio.png",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/composio",
    restartRequired: true,
    // No recommendedSkills entry: the composio skill (+ its google siblings) is
    // seeded as a system default on every agent, so a remote-install action here
    // would just create a duplicate global-scope row next to the seeded one.
    fields: [
      {
        key: "COMPOSIO_API_KEY",
        label: "Project API key",
        type: "password",
        required: true,
        isSecret: true,
        helpText:
          "Composio project API key injected into `agent-swarm x composio ...` and the `swarm_x` MCP tool. Use this for normal Tool Router requests.",
        affectsRestart: true,
      },
      {
        key: "COMPOSIO_ORG_API_KEY",
        label: "Organization API key",
        type: "password",
        isSecret: true,
        helpText:
          "Optional organization-level key for requests that need org scope. The CLI uses it only with `--org`; `swarm_x` uses it when `useOrgKey` is true.",
        affectsRestart: true,
      },
      {
        key: "COMPOSIO_BASE_URL",
        label: "Base URL",
        type: "text",
        advanced: true,
        placeholder: "https://backend.composio.dev/api/v3",
        helpText:
          "Override the Composio API base URL for staging or self-hosted gateways. Leave blank for the default v3 API.",
        affectsRestart: true,
      },
    ],
  },

  // --------------------------------------------------------------- Serply
  {
    id: "serply",
    name: "Serply",
    description:
      "Google search, news and scholar results for agent research, over the Serply REST API.",
    category: "other",
    iconKey: "search",
    logoImg: "/integration-logos/serply.png",
    docsUrl: "https://serply.io/docs",
    recommendedSkills: [
      {
        name: "serply-search",
        source: "template",
        templateRepo: "desplega-ai/agent-swarm",
        templatePath: "templates/skills/serply-search",
        roles: ["lead", "worker"],
        reason:
          "Endpoints, response field names, and the Cloudflare User-Agent requirement. The key on its own does not tell an agent that scholar rows live under `articles` while `results` comes back empty.",
        installOnSetup: true,
      },
    ],
    fields: [
      {
        key: "SERPLY_API_KEY",
        label: "API key",
        type: "password",
        required: true,
        isSecret: true,
        helpText:
          "Serply API key, read by the serply-search skill and sent as the `X-Api-Key` header. Get one at https://serply.io",
      },
    ],
  },

  // -------------------------------------------------------------- Anthropic
  {
    id: "anthropic",
    name: "Anthropic",
    description: "Claude API access for workers. Supports API key or OAuth (Claude Code).",
    category: "llm",
    iconKey: "brain",
    providerIconKey: "anthropic",
    docsUrl: "https://docs.agent-swarm.dev/docs/guides/harness-configuration",
    restartRequired: true,
    fields: [
      {
        key: "CLAUDE_CODE_OAUTH_TOKEN",
        label: "Claude Code OAuth token",
        type: "password",
        isSecret: true,
        placeholder: "sk-ant-oat01-...",
        helpText:
          "Run `claude setup-token` (Claude Code CLI) to generate. Takes precedence over ANTHROPIC_API_KEY when both are set. Agents rotate across the tokens.",
        credentialPool: true,
        affectsRestart: true,
      },
      {
        key: "ANTHROPIC_API_KEY",
        label: "API key",
        type: "password",
        isSecret: true,
        placeholder: "sk-ant-...",
        helpText:
          "Anthropic API key. Used when no Claude Code OAuth token is set. Agents rotate across the keys.",
        credentialPool: true,
        affectsRestart: true,
      },
    ],
  },

  // ------------------------------------------------------------ OpenRouter
  {
    id: "openrouter",
    name: "OpenRouter",
    description: "Route model calls through OpenRouter (Claude, Gemini, GPT, Mistral, etc.).",
    category: "llm",
    iconKey: "route",
    providerIconKey: "openrouter",
    docsUrl: "https://docs.agent-swarm.dev/docs/guides/harness-configuration",
    restartRequired: true,
    fields: [
      {
        key: "OPENROUTER_API_KEY",
        label: "API key",
        type: "password",
        required: true,
        isSecret: true,
        placeholder: "sk-or-...",
        helpText: "OpenRouter API key. Agents rotate across the keys.",
        credentialPool: true,
        affectsRestart: true,
      },
    ],
  },

  // ------------------------------------- OpenAI-compatible registry providers
  // NaN, Helmcode, ...: one card per `@desplega/model-catalog` registry entry.
  ...openAICompatibleIntegrations(),

  // ---------------------------------------------------------------- OpenAI
  {
    id: "openai",
    name: "OpenAI",
    description: "OpenAI API access for Codex workers and other OpenAI-backed harnesses.",
    category: "llm",
    iconKey: "sparkles",
    providerIconKey: "openai",
    docsUrl: "https://docs.agent-swarm.dev/docs/guides/harness-configuration",
    restartRequired: true,
    fields: [
      {
        key: "OPENAI_API_KEY",
        label: "API key",
        type: "password",
        required: true,
        isSecret: true,
        placeholder: "sk-...",
        helpText: "OpenAI API key. Used by the codex provider when no ChatGPT OAuth is stored.",
        affectsRestart: true,
      },
    ],
  },

  // ------------------------------------------------------ Memory (embeddings)
  {
    id: "memory",
    name: "Memory (embeddings)",
    description:
      "Embed agent memories for semantic recall through any OpenAI-compatible embeddings endpoint.",
    category: "llm",
    iconKey: "brain",
    docsUrl: "https://docs.agent-swarm.dev/docs/architecture/memory",
    specialFlow: "memory-embeddings",
    alternatives: [{ id: "openai-fallback", label: "OpenAI API key", keys: ["OPENAI_API_KEY"] }],
    fields: [
      {
        key: "EMBEDDING_API_KEY",
        label: "API key",
        type: "password",
        required: true,
        isSecret: true,
        helpText: "Key for the embeddings endpoint. Falls back to OPENAI_API_KEY when unset.",
      },
      {
        key: "EMBEDDING_API_BASE_URL",
        label: "Base URL",
        type: "text",
        placeholder: "https://api.openai.com/v1",
        helpText:
          "OpenAI-compatible base URL. Azure / Microsoft Foundry: https://<resource>.services.ai.azure.com/openai/v1.",
      },
      {
        key: "EMBEDDING_MODEL",
        label: "Model",
        type: "text",
        placeholder: "text-embedding-3-small",
        helpText: "Embedding model id. On Azure, the embedding deployment name.",
      },
    ],
  },

  // ---------------------------------------------------------- Transcription
  {
    id: "transcription",
    name: "Transcription",
    description:
      "Transcribe voice notes and audio files into task text with ElevenLabs, OpenAI or Groq.",
    category: "llm",
    iconKey: "mic",
    docsUrl: "https://docs.agent-swarm.dev/docs/integrations/chat-sdk#voice-notes",
    specialFlow: "transcription",
    restartRequired: false,
    presenceKeys: TRANSCRIPTION_PRESENCE_KEYS,
    fields: [
      {
        key: "TRANSCRIPTION_PROVIDER",
        label: "Provider",
        type: "select",
        placeholder: "Auto-detect",
        options: TRANSCRIPTION_PROVIDERS.map((p) => ({ value: p.id, label: p.label })),
        helpText:
          "Unset: auto-detect from the keys above. Set: use this provider. Without an API key below, it uses that provider's own key. openai also covers self-hosted whisper servers.",
      },
      {
        key: "TRANSCRIPTION_API_KEY",
        label: "API key",
        type: "password",
        isSecret: true,
        writeOnly: true,
        helpText:
          "Optional. Overrides the auto-detected key. Only the API server reads it: it is never exported to agents or scripts.",
        helpOnPage: true,
      },
      {
        key: "TRANSCRIPTION_BASE_URL",
        label: "Base URL",
        type: "text",
        placeholder: "Provider default",
        helpText:
          "Applies only with the API key above; an auto-detected key always goes to its provider. Empty uses the provider's default: https://api.elevenlabs.io/v1, https://api.openai.com/v1 or https://api.groq.com/openai/v1.",
        advanced: true,
      },
      {
        key: "TRANSCRIPTION_MODEL",
        label: "Model",
        type: "text",
        placeholder: "Provider default",
        helpText:
          "Empty uses the provider's default: scribe_v2 (ElevenLabs), whisper-1 (OpenAI) or whisper-large-v3-turbo (Groq).",
        advanced: true,
      },
    ],
  },

  // ---------------------------------------------------------- Amazon Bedrock
  {
    id: "bedrock",
    name: "Amazon Bedrock",
    description:
      "Route pi/pi-mono and Claude Code harness calls to Amazon Bedrock with auth delegated to the AWS SDK credential chain.",
    category: "llm",
    iconKey: "cloud",
    providerIconKey: "amazon-bedrock",
    docsUrl:
      "https://docs.agent-swarm.dev/docs/guides/harness-providers#pi-mono--amazon-bedrock-auth",
    restartRequired: true,
    fields: [],
    configGroups: [
      {
        id: "pi-mono",
        title: "pi / pi-mono",
        description:
          "Use pi-mono's Bedrock routing prefix while AWS credentials resolve through the SDK default chain.",
        docsUrl:
          "https://docs.agent-swarm.dev/docs/guides/harness-providers#pi-mono--amazon-bedrock-auth",
        fields: [
          {
            key: "MODEL_OVERRIDE",
            label: "Model override",
            type: "text",
            required: true,
            placeholder: "amazon-bedrock/anthropic.claude-sonnet-4-20250514-v1:0",
            helpText:
              "Use the amazon-bedrock/<model-id> prefix to route pi/pi-mono through Amazon Bedrock.",
            affectsRestart: true,
          },
          {
            key: "AWS_REGION",
            label: "AWS region",
            type: "text",
            required: true,
            placeholder: "us-east-1",
            helpText:
              "Must be a Bedrock-enabled AWS region. AWS_DEFAULT_REGION also works for the SDK.",
            affectsRestart: true,
          },
          {
            key: "AWS_ACCESS_KEY_ID",
            label: "AWS access key ID",
            type: "password",
            isSecret: true,
            helpText:
              "Optional static credentials path. Pair with AWS_SECRET_ACCESS_KEY for the simplest Bedrock setup.",
            affectsRestart: true,
          },
          {
            key: "AWS_SECRET_ACCESS_KEY",
            label: "AWS secret access key",
            type: "password",
            isSecret: true,
            helpText:
              "Optional static credentials path. Profiles, AWS SSO, web-identity, credential_process, and assume-role chains also work.",
            affectsRestart: true,
          },
          {
            key: "AWS_SESSION_TOKEN",
            label: "AWS session token",
            type: "password",
            isSecret: true,
            placeholder: "Optional for temporary credentials",
            helpText:
              "Optional for temporary static credentials. See the harness-providers guide for all AWS SDK default credential chain sources.",
            affectsRestart: true,
          },
        ],
      },
      {
        id: "claude-code",
        title: "Claude Code",
        description:
          "Enable Claude Code's native Amazon Bedrock provider and optionally pin Bedrock inference profile IDs.",
        docsUrl: "https://code.claude.com/docs/en/amazon-bedrock",
        fields: [
          {
            key: "CLAUDE_CODE_USE_BEDROCK",
            label: "Enable Bedrock",
            type: "text",
            required: true,
            placeholder: "1",
            helpText: "Set to 1 or true to route Claude Code through Amazon Bedrock.",
            affectsRestart: true,
          },
          {
            key: "AWS_REGION",
            label: "AWS region",
            type: "text",
            required: true,
            placeholder: "us-east-1",
            helpText:
              "Required by Claude Code; it does not read AWS_REGION from ~/.aws/config. Use a region where your selected Bedrock models or inference profiles are available.",
            affectsRestart: true,
          },
          {
            key: "ANTHROPIC_MODEL",
            label: "Primary model override",
            type: "text",
            placeholder: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
            helpText:
              "Optional Bedrock inference profile ID or application inference profile ARN for the primary Claude Code model. Cross-region profile IDs commonly use a prefix such as us.",
            affectsRestart: true,
          },
          {
            key: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            label: "Small/fast model",
            type: "text",
            placeholder: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
            helpText:
              "Optional Haiku-class model for background tasks such as session title generation. Claude Code defaults this to the primary model on Bedrock when Haiku is not enabled.",
            affectsRestart: true,
          },
          {
            key: "ANTHROPIC_SMALL_FAST_MODEL",
            label: "Small/fast model (deprecated)",
            type: "text",
            advanced: true,
            placeholder: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
            helpText:
              "Deprecated Claude Code small/fast model override. Prefer ANTHROPIC_DEFAULT_HAIKU_MODEL for new Bedrock setups.",
            affectsRestart: true,
          },
          {
            key: "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
            label: "Small/fast model region",
            type: "text",
            placeholder: "us-west-2",
            helpText:
              "Optional region override for the small/fast model. On Bedrock this only matters when ANTHROPIC_DEFAULT_HAIKU_MODEL, or the deprecated ANTHROPIC_SMALL_FAST_MODEL, is set.",
            affectsRestart: true,
          },
          {
            key: "AWS_PROFILE",
            label: "AWS profile",
            type: "text",
            placeholder: "myprofile",
            helpText:
              "Optional AWS SDK profile after running aws sso login or configuring ~/.aws credentials.",
            affectsRestart: true,
          },
          {
            key: "AWS_ACCESS_KEY_ID",
            label: "AWS access key ID",
            type: "password",
            isSecret: true,
            helpText:
              "Optional static credentials path. Claude Code also supports AWS profiles, SSO, existing environment credentials, and Bedrock API keys.",
            affectsRestart: true,
          },
          {
            key: "AWS_SECRET_ACCESS_KEY",
            label: "AWS secret access key",
            type: "password",
            isSecret: true,
            helpText: "Optional static credentials path. Pair with AWS_ACCESS_KEY_ID.",
            affectsRestart: true,
          },
          {
            key: "AWS_SESSION_TOKEN",
            label: "AWS session token",
            type: "password",
            isSecret: true,
            placeholder: "Optional for temporary credentials",
            helpText: "Optional for temporary static credentials.",
            affectsRestart: true,
          },
          {
            key: "AWS_BEARER_TOKEN_BEDROCK",
            label: "Bedrock API key",
            type: "password",
            isSecret: true,
            helpText:
              "Optional Bedrock API key alternative when you do not want full AWS credentials.",
            affectsRestart: true,
          },
          {
            key: "ANTHROPIC_BEDROCK_BASE_URL",
            label: "Bedrock base URL",
            type: "text",
            advanced: true,
            placeholder: "https://bedrock-runtime.us-east-1.amazonaws.com",
            helpText: "Optional endpoint override for custom endpoints or gateways.",
            affectsRestart: true,
          },
          {
            key: "DISABLE_PROMPT_CACHING",
            label: "Disable prompt caching",
            type: "text",
            advanced: true,
            placeholder: "1",
            helpText:
              "Optional escape hatch. Prompt caching may not be available in every Bedrock model or region.",
            affectsRestart: true,
          },
          {
            key: "ENABLE_PROMPT_CACHING_1H",
            label: "Use 1-hour prompt cache",
            type: "text",
            advanced: true,
            placeholder: "1",
            helpText:
              "Optional. Requests a 1-hour prompt cache TTL instead of the 5-minute default; Claude Code docs note the longer TTL is billed at a higher rate.",
            helpOnPage: true,
            affectsRestart: true,
          },
        ],
      },
    ],
  },

  // ---------------------------------------------------------- Codex OAuth
  {
    id: "codex-oauth",
    name: "Codex (ChatGPT OAuth)",
    description:
      "Authenticate codex workers with your ChatGPT accounts. Sign in with the codex-login CLI command.",
    category: "llm",
    iconKey: "key-round",
    logoSrc: "/harness-logos/codex.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/guides/provider-auth/codex-oauth",
    specialFlow: "codex-cli",
    restartRequired: true,
    fields: [],
    // Each sign-in stores a global `codex_oauth_<n>` row. `codex_oauth` is the legacy slot 0.
    alternatives: [
      { id: "oauth", label: "ChatGPT OAuth", keys: ["codex_oauth_*"] },
      { id: "legacy", label: "ChatGPT OAuth (legacy row)", keys: ["codex_oauth"] },
    ],
  },

  // -------------------------------------------------- Claude Managed Agents
  {
    id: "claude-managed",
    name: "Claude Managed Agents",
    description:
      "Run swarm tasks in Anthropic's managed cloud sandbox. Requires running the claude-managed-setup CLI once to create the Anthropic-side agent + environment.",
    category: "llm",
    iconKey: "cloud",
    logoSrc: "/harness-logos/claude-managed.svg",
    docsUrl: "https://docs.agent-swarm.dev/docs/guides/harness-configuration#claude-managed-agents",
    specialFlow: "claude-managed-cli",
    restartRequired: true,
    fields: [
      {
        key: "ANTHROPIC_API_KEY",
        label: "Anthropic API key",
        type: "password",
        required: true,
        isSecret: true,
        placeholder: "sk-ant-...",
        helpText: "Used by claude-managed sessions. Stored encrypted at rest in swarm_config.",
        affectsRestart: true,
      },
      {
        key: "MANAGED_AGENT_ID",
        label: "Managed agent ID",
        type: "text",
        required: true,
        placeholder: "agent_...",
        helpText: "From `bunx @desplega.ai/agent-swarm claude-managed-setup`.",
        affectsRestart: true,
      },
      {
        key: "MANAGED_ENVIRONMENT_ID",
        label: "Managed environment ID",
        type: "text",
        required: true,
        placeholder: "env_...",
        helpText: "From `bunx @desplega.ai/agent-swarm claude-managed-setup`.",
        affectsRestart: true,
      },
      {
        key: "MCP_BASE_URL",
        label: "MCP base URL",
        type: "text",
        required: true,
        placeholder: "https://api.swarm.example.com",
        helpText:
          "Must be HTTPS-public so Anthropic's sandbox can reach `/mcp`. Reuses the same env var as Jira webhook setup.",
        affectsRestart: true,
      },
      {
        key: "MANAGED_AGENT_MODEL",
        label: "Default model",
        type: "text",
        placeholder: "claude-sonnet-5-6",
        helpText: "Optional override. Defaults to claude-sonnet-5-6.",
      },
    ],
  },

  // ----------------------------------------------- Google Search Console
  {
    id: "gsc",
    name: "Google Search Console",
    description: "Let reporting automations query Search Console performance data.",
    category: "observability",
    iconKey: "chart-line",
    logoSrc: "/integration-logos/google-search-console.svg",
    docsUrl:
      "https://docs.agent-swarm.dev/docs/reference/environment-variables#google-search-console",
    alternatives: [
      { id: "json", label: "Service account JSON (plain)", keys: ["GSC_SERVICE_ACCOUNT_JSON"] },
    ],
    fields: [
      {
        key: "GSC_SERVICE_ACCOUNT_BASE64",
        label: "Service account JSON (base64)",
        type: "textarea",
        required: true,
        isSecret: true,
        placeholder: "eyJ0eXBlIjoic2VydmljZV9hY2NvdW50IiwgLi4ufQ==",
        helpText:
          "Base64-encoded Google service-account JSON with access to the Search Console property.",
      },
      {
        key: "GSC_SERVICE_ACCOUNT_JSON",
        label: "Service account JSON (plain)",
        type: "textarea",
        isSecret: true,
        advanced: true,
        placeholder: '{"type":"service_account", ...}',
        helpText:
          "Optional alternative to the base64 field. Use one service-account format, not both.",
      },
    ],
  },

  // -------------------------------------------------------------- AgentFS
  {
    id: "agentfs",
    name: "AgentFS",
    description: "Use shared persistent storage for agent work and task attachments.",
    category: "other",
    iconKey: "hard-drive",
    docsUrl: "https://docs.agent-swarm.dev/docs/guides/agent-fs-co-deployment",
    fields: [
      {
        key: "AGENT_FS_API_URL",
        label: "API URL",
        type: "text",
        required: true,
        placeholder: "http://agent-fs:7433",
        helpText: "AgentFS API endpoint reachable from the Agent Swarm API server.",
      },
      {
        key: "API_AGENT_FS_API_KEY",
        label: "Service API key",
        type: "password",
        required: true,
        isSecret: true,
        writeOnly: true,
        helpText: "API-owned bootstrap key used to provision the shared organization and agents.",
      },
      {
        key: "AGENT_FS_DEFAULT_ORG_ID",
        label: "Default organization ID",
        type: "text",
        required: true,
        helpText: "Organization used for shared swarm files and attachment pointers.",
      },
      {
        key: "AGENT_FS_DEFAULT_DRIVE_ID",
        label: "Default drive ID",
        type: "text",
        required: true,
        helpText: "Shared drive used when an attachment does not provide a drive explicitly.",
      },
    ],
  },

  // ------------------------------------------------------------ business-use
  {
    id: "business-use",
    name: "business-use",
    description: "Emit system invariants to business-use for flow tracking. No-op when unset.",
    category: "observability",
    iconKey: "chart-line",
    // No docs-site page exists for business-use; the in-repo doc is canonical.
    docsUrl: "https://github.com/desplega-ai/agent-swarm/blob/main/BUSINESS_USE.md",
    fields: [
      {
        key: "BUSINESS_USE_API_KEY",
        label: "API key",
        type: "password",
        required: true,
        isSecret: true,
        helpText: "business-use API key. SDK enters no-op mode when this is missing.",
      },
      {
        key: "BUSINESS_USE_URL",
        label: "Backend URL",
        type: "text",
        placeholder: "https://bu.example.com",
        helpText:
          "Override the business-use backend URL (e.g. for self-hosted or local dev on :13370).",
      },
    ],
  },
];
