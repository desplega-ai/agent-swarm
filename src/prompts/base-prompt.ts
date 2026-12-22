/**
 * System prompt assembly for agent sessions (prompt v2).
 *
 * Order, static before volatile:
 *
 *   A-D, F, G  composite session template (role + persona, contract, workspace,
 *              memory, communication, secrets) from session-templates.ts
 *   E          outputs (gated on AGENT_FS_API_URL and the pages capability)
 *   H          deployment-gated notes: slack, use-case channel thread (lead), steering
 *   I          tools and skills (harness tool discovery, skills, MCP server names)
 *   J          agent notes: CLAUDE.md, only when edited
 *
 * The runner appends the operator SYSTEM_PROMPT after this.
 *
 * Keep the system prompt cache-stable except where it must point at the
 * session's instruction copies. Per-task context (repository, scripts-only Slack, requester
 * profile, cwd warning) goes into the task prompt instead; see
 * `getTaskContextPrompt` and the runner's `buildTaskSessionPrompts`.
 */

import type { ProviderTraits, SessionInstructionFiles } from "../providers/types";
import { getSlackConfiguration } from "../slack/config";
import {
  agentsMayMerge,
  type ProviderName,
  type RepoMergePolicy,
  type RequestCompositionPartInput,
} from "../types";
import {
  agentFsFileLinkQuery,
  getAgentFsDefaultDriveId,
  getAgentFsDefaultOrgId,
  getAppUrl,
  resolveAgentFsLinkBase,
} from "../utils/constants";
import { isEnvFlagEnabled, isMarketplaceEnabled } from "../utils/env-flag";
import { TOOLS_MD_PATH, WORKSPACE_CLAUDE_MD_PATH } from "../utils/profile-paths";
import { isSteeringEnabled } from "../utils/steering-enabled";
import { matchesDefaultClaudeMd, matchesDefaultIdentityMd } from "./defaults";
import { resolveTemplateAsync } from "./resolver";

// Side-effect import: register all system + session templates
import "./session-templates";

/** Max characters for the injected agent CLAUDE.md section before truncation */
export const BOOTSTRAP_MAX_CHARS = 20_000;

/**
 * Max total characters for the whole base prompt.
 *
 * Sized to stay safely below Linux's `MAX_ARG_STRLEN = 131,072` bytes, the
 * per-argv-element kernel limit that bit Picateclas attempts 4-6
 * (2026-05-28). The base-prompt becomes one argv element when the claude
 * adapter passes `--append-system-prompt <prompt>`, so the prompt MUST stay
 * under MAX_ARG_STRLEN even with a few KB of growth. The claude-adapter
 * also stages the prompt to a file (`--append-system-prompt-file`) as a
 * belt-and-braces fix, but the budget cap is the cheap insurance for any
 * code path that ever passes the prompt inline.
 */
const BOOTSTRAP_TOTAL_MAX_CHARS = 120_000;

/**
 * Per-section cap applied to the *repo* CLAUDE.md when it is inlined (opencode
 * only). The agent-swarm OSS one is ~18 KB and the biggest piece of the task
 * context.
 */
const REPO_CLAUDE_MD_MAX_CHARS = 12_000;

/**
 * Providers that get the agent's CLAUDE.md in the system prompt. Claude also
 * keeps the editable copy at ~/.claude/CLAUDE.md but excludes it from its
 * memory load (claude-flag-settings.ts), so it is read once, from the cached
 * system prompt instead of an uncached message.
 */
const CLAUDE_MD_INJECT_PROVIDERS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "opencode",
  "pi",
]);

/** Where each provider's editable CLAUDE.md lives, for the truncation notice. */
function claudeMdSourcePath(provider: string): string {
  return provider === "claude" ? "~/.claude/CLAUDE.md" : WORKSPACE_CLAUDE_MD_PATH;
}

/** Existing templates and notes can contain literal links to the boot mirrors. */
function pointAtSessionInstructions(text: string, files?: SessionInstructionFiles): string {
  if (!files) return text;
  return text
    .replaceAll(TOOLS_MD_PATH, () => files.toolsMdPath)
    .replaceAll(WORKSPACE_CLAUDE_MD_PATH, () => files.claudeMdPath)
    .replaceAll("/workspace/TOOLS.md", () => files.toolsMdPath)
    .replaceAll("/workspace/CLAUDE.md", () => files.claudeMdPath);
}

/** Public guide for the per-repo merge policy and the swarm auto-merger. */
const REPO_MERGE_POLICY_DOCS_URL = "https://docs.agent-swarm.dev/docs/guides/repo-merge-policy";

/** Providers that get the repo CLAUDE.md inlined until native loading is verified. */
const REPO_CLAUDE_MD_INLINE_PROVIDERS: ReadonlySet<string> = new Set(["opencode"]);

/**
 * Template event for the tool-discovery line. Amp, Codex and OpenCode run MCP
 * tools inside their own code sandbox (`code_exec`, `exec`, `execute`), each
 * with its own call shape, and fx defers them behind `toolbox` (search, then run) under
 * `mcp_<server>_<tool>` names, so the generic lines are wrong for them.
 */
function toolDiscoveryEvent(provider: string, hasToolSearch: boolean): string {
  switch (provider) {
    case "amp":
      return "system.agent.tool_discovery.amp";
    case "fx":
      return "system.agent.tool_discovery.fx";
    case "codex":
      return "system.agent.tool_discovery.codex";
    case "opencode":
      return "system.agent.tool_discovery.opencode";
    default:
      return hasToolSearch
        ? "system.agent.tool_discovery.search"
        : "system.agent.tool_discovery.direct";
  }
}

export function areSlackPromptToolsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  serverCapabilities?: string[],
): boolean {
  const config = getSlackConfiguration(env);
  if (config.disabled || !config.mode) return false;

  // Preserve the socket credential gate. For the HTTP contract, workers use
  // the server tool capability without needing the API-owned signing secret.
  if (serverCapabilities && !serverCapabilities.includes("slack")) return false;
  if (config.mode === "http" && serverCapabilities) return true;
  return config.missingCredentials.length === 0;
}

export type BasePromptArgs = {
  role: string;
  agentId: string;
  /** The agent's own declared skill tags (task routing). Also an input to the generated defaults. */
  capabilities?: string[];
  /**
   * The API server's enabled capability flags (which MCP tool groups it
   * registers), from the register response. Gates prompt sections that
   * instruct capability-gated tools so agents aren't told about tools the
   * server doesn't expose. Undefined when the server is older and doesn't
   * report it; sections then fall back to their legacy inclusion rules.
   */
  serverCapabilities?: string[];
  traits?: ProviderTraits;
  /** Harness provider for this session. Gates the CLAUDE.md injection. */
  provider?: ProviderName;
  /**
   * Resolved by the runner from the worker environment and raw config row.
   * Direct callers retain the process-env fallback below during migration.
   */
  scriptsOnly?: boolean;
  name?: string;
  description?: string;
  soulMd?: string;
  identityMd?: string;
  claudeMd?: string;
  instructionFiles?: SessionInstructionFiles;
  /** Pre-fetched skill summaries for the tools and skills section */
  skillsSummary?: { name: string; description: string }[];
  /** The extensions that are on. Lead only. */
  installedExtensions?: { name: string; description: string }[];
  /** Names of the MCP servers connected for this agent */
  mcpServers?: string[];
  /**
   * The task's resolved AGENT_FS_DEFAULT_ORG_ID / _DRIVE_ID for the file-link
   * line (runner: `fetchAgentFsDrive`). Unset: read from process.env.
   */
  agentFsDrive?: { orgId?: string; driveId?: string };
};

export type RepoContext = {
  claudeMd?: string | null;
  clonePath: string;
  warning?: string | null;
  autoStashes?: { ref: string; message: string }[];
  guidelines?: {
    prChecks: string[];
    mergeChecks: string[];
    allowMerge?: boolean;
    review: string[];
    mergePolicy?: RepoMergePolicy;
  } | null;
};

export type SlackTaskContext = { channelId: string; threadTs?: string };

/** Inputs for the per-task context that rides in the task prompt. */
export type TaskContextPromptArgs = Pick<
  BasePromptArgs,
  "role" | "traits" | "provider" | "scriptsOnly" | "serverCapabilities"
> & {
  repoContext?: RepoContext;
  /** The harness uses worker-owned instructions for this task. */
  skipRepositoryInstructions?: boolean;
  /** Slack context from the current task, if present */
  slackContext?: SlackTaskContext;
  /** The task's `taskType`; the repository's review guidance prints for review types only. */
  taskType?: string;
};

function promptFlags(args: Pick<BasePromptArgs, "traits" | "provider" | "scriptsOnly">) {
  const {
    hasMcp = true,
    hasToolSearch = false,
    hasLocalEnvironment: hasLocalEnv = true,
    nativeSkillDiscovery = true,
  } = args.traits ?? {};
  const scriptsOnly = args.scriptsOnly ?? process.env.SCRIPTS_ONLY_MCP === "true";
  return {
    hasMcp,
    hasToolSearch,
    hasLocalEnv,
    nativeSkillDiscovery,
    provider: args.provider ?? "claude",
    // Experimental scripts-only MCP surface (code-mode).
    scriptsOnlyMode: hasMcp && scriptsOnly,
  };
}

/** Collapse block seams to one blank line, as the final prompt does. */
const collapseSeams = (text: string): string => text.replace(/\n{3,}/g, "\n\n");

export const getBasePrompt = async (args: BasePromptArgs): Promise<string> =>
  (await getBasePromptWithParts(args)).prompt;

/**
 * The base prompt plus the size of each piece in it, for the request
 * composition manifest. Each part's chars are the growth of the collapsed
 * prompt, so the parts sum to `prompt.length` exactly. The prompt text is the
 * same one `getBasePrompt` returns.
 */
export const getBasePromptWithParts = async (
  args: BasePromptArgs,
): Promise<{ prompt: string; parts: RequestCompositionPartInput[] }> => {
  const { role, agentId, traits } = args;
  const { hasMcp, hasToolSearch, hasLocalEnv, nativeSkillDiscovery, provider, scriptsOnlyMode } =
    promptFlags(args);
  const steerModes = traits?.steerModes ?? [];

  const defaultsInput = {
    name: args.name ?? agentId,
    description: args.description,
    role,
    capabilities: args.capabilities,
  };

  // A. Persona: description, SOUL.md always, IDENTITY.md only when edited.
  const personaParts: string[] = [];
  if (args.description) personaParts.push(args.description);
  if (args.soulMd) personaParts.push(args.soulMd.trim());
  if (args.identityMd && !matchesDefaultIdentityMd(args.identityMd, defaultsInput)) {
    personaParts.push(args.identityMd.trim());
  }
  const persona = personaParts.length > 0 ? `\n${personaParts.join("\n\n")}\n` : "";

  const vars: Record<string, string> = {
    name: args.name ?? "an agent",
    role,
    agentId,
    persona,
    // Deployment-level, so the lead's use-case link keeps the prompt cache-stable.
    appUrl: getAppUrl(),
  };

  // Composite choice by traits, then role.
  let compositeEventType: string;
  if (!hasMcp) {
    // No MCP means no tools to name and no lead role (devin).
    compositeEventType = "system.session.worker.remote";
  } else if (!hasLocalEnv) {
    // MCP tools but no container or /workspace mirrors (claude-managed).
    compositeEventType =
      role === "lead" ? "system.session.lead.managed" : "system.session.worker.managed";
  } else if (role === "lead") {
    compositeEventType = "system.session.lead";
  } else {
    compositeEventType = "system.session.worker";
  }
  const renderComposite = async (variables: Record<string, string>) => {
    const result = await resolveTemplateAsync(compositeEventType, variables);
    return {
      ...result,
      text: pointAtSessionInstructions(result.text, args.instructionFiles),
    };
  };
  const compositeResult = await renderComposite(vars);
  let prompt = compositeResult.text;

  const parts: RequestCompositionPartInput[] = [];
  let measured = 0;
  // Size of everything appended since the last call, after seam collapsing.
  const grown = (): number => {
    const length = collapseSeams(prompt).length;
    const delta = length - measured;
    measured = length;
    return delta;
  };
  const section = (id: string, chars: number): void => {
    parts.push({ kind: "system_section", id, label: id, chars });
  };
  // The persona counts only as much as it adds to the rendered composite: an
  // override that drops {{persona}} renders none of it, one that moves it
  // elsewhere still counts it. The sections come from the render without it.
  const sectionsResult = persona
    ? await renderComposite({ ...vars, persona: "" })
    : compositeResult;
  parts.push(...compositeParts(compositeEventType, sectionsResult, grown()));

  // Experimental scripts-only MCP surface (code-mode): named swarm tools are
  // not registered, so tell the agent everything goes through script-run.
  if (scriptsOnlyMode) {
    const scriptsOnlyResult = await resolveTemplateAsync("system.agent.scripts_only_mode", {});
    prompt += `\n${scriptsOnlyResult.text}`;
    section("system.agent.scripts_only_mode", grown());
  }

  // Server-side capability flags gate which MCP tool groups the API server
  // registers. When the server is older and didn't report its capabilities,
  // `whenUnknown` picks the legacy behavior per section.
  const serverHasCapability = (cap: string, whenUnknown: boolean): boolean =>
    args.serverCapabilities ? args.serverCapabilities.includes(cap) : whenUnknown;

  // E. Outputs. Pages and apps register under the `pages` capability; the
  // agent-fs CLI needs a local environment with AGENT_FS_API_URL set.
  if (hasMcp && serverHasCapability("pages", true)) {
    const agentFsConfigured = hasLocalEnv && Boolean(process.env.AGENT_FS_API_URL);
    const outputsEvent = agentFsConfigured
      ? "system.agent.outputs"
      : "system.agent.outputs.no_agent_fs";
    const fileLinkBase = resolveAgentFsLinkBase("prompt");
    const agentFsDrive = args.agentFsDrive ?? {
      orgId: getAgentFsDefaultOrgId(),
      driveId: getAgentFsDefaultDriveId(),
    };
    const outputsResult = await resolveTemplateAsync(outputsEvent, {
      fileLinkBase,
      fileLinkQuery: agentFsFileLinkQuery(fileLinkBase),
      // Real ids, so agents stop guessing names like swarm/default for the placeholders.
      fileLinkOrg: agentFsDrive.orgId ?? "<org>",
      fileLinkDrive: agentFsDrive.driveId ?? "<drive>",
    });
    prompt += outputsResult.text;
    section(outputsEvent, grown());
  }

  // H. Slack. One block for both roles; the scripts-only variant covers Slack
  // via ctx.swarm.slack_* for Slack-originated tasks.
  const slackPromptToolsEnabled = areSlackPromptToolsEnabled(process.env, args.serverCapabilities);
  if (hasMcp && slackPromptToolsEnabled && !scriptsOnlyMode) {
    const slackResult = await resolveTemplateAsync("system.agent.slack", {});
    prompt += slackResult.text;
    section("system.agent.slack", grown());
  }

  // Use-case channel thread (lead only: every posting tool is lead-only).
  if (
    hasMcp &&
    role === "lead" &&
    !scriptsOnlyMode &&
    (slackPromptToolsEnabled || serverHasCapability("chat-sdk", false))
  ) {
    const threadResult = await resolveTemplateAsync("system.agent.lead.channel_thread", {});
    prompt += threadResult.text;
    section("system.agent.lead.channel_thread", grown());
  }

  if (
    hasMcp &&
    isSteeringEnabled() &&
    steerModes.length > 0 &&
    !scriptsOnlyMode &&
    // steer-task/accept-steer register under the core capability (steering
    // works on directly-assigned tasks, not just the pool).
    serverHasCapability("core", true)
  ) {
    const steeringResult = await resolveTemplateAsync("system.agent.steering", {});
    prompt += steeringResult.text;
    section("system.agent.steering", grown());
  }

  // Rich cards (task uiSpec). Read the flag here, never in a module-level
  // const: the worker layers swarm_config rows into process.env at runtime.
  if (hasMcp && !scriptsOnlyMode && isEnvFlagEnabled("UI_SPEC_ENABLED", true)) {
    const uiSpecResult = await resolveTemplateAsync("system.agent.ui_spec", {});
    prompt += uiSpecResult.text;
    section("system.agent.ui_spec", grown());
  }

  // I. Tools and skills. Skipped without MCP: the discovery tools are MCP tools.
  if (hasMcp) {
    const discoveryEvent = toolDiscoveryEvent(provider, hasToolSearch);
    const discoveryResult = await resolveTemplateAsync(discoveryEvent, {});
    const toolsResult = await resolveTemplateAsync(
      "system.agent.tools_skills",
      renderToolsAndSkillsVars({
        skillsSummary: args.skillsSummary,
        mcpServers: args.mcpServers,
        // pi defers installed MCP servers together with swarm tools.
        mcpToolsDeferred: provider === "pi" && hasToolSearch,
        nativeSkillDiscovery,
        toolDiscovery: discoveryResult.text,
        hasLocalEnv,
      }),
    );
    prompt += toolsResult.text;
    // The discovery line rides inside tools_skills as a variable.
    const toolsChars = grown();
    const discoveryChars = toolsResult.text.includes(discoveryResult.text)
      ? Math.min(discoveryResult.text.length, toolsChars)
      : 0;
    if (discoveryChars > 0) section(discoveryEvent, discoveryChars);
    section("system.agent.tools_skills", toolsChars - discoveryChars);

    // Lead docs pointer: only when the lead has the `swarm-docs` skill. The
    // skill list is unknown on claude-managed (the cloud sandbox owns skill
    // delivery) and before the first skill load, so render it then.
    if (role === "lead" && hasSkill(args.skillsSummary, "swarm-docs")) {
      const docsResult = await resolveTemplateAsync("system.agent.lead.docs", {});
      prompt += docsResult.text;
      section("system.agent.lead.docs", grown());
    }

    // Lead extension pointer: `extension-search` registers under the `scripts` capability, and
    // its links open only while the marketplace is on.
    if (
      role === "lead" &&
      isMarketplaceEnabled() &&
      serverHasCapability("scripts", false) &&
      hasSkill(args.skillsSummary, "extension-discovery")
    ) {
      const extensionsResult = await resolveTemplateAsync("system.agent.lead.extensions", {});
      prompt += extensionsResult.text;
      section("system.agent.lead.extensions", grown());
    }

    if (role === "lead" && args.installedExtensions?.length) {
      const installedResult = await resolveTemplateAsync("system.agent.lead.installed_extensions", {
        extension_list: renderInstalledExtensions(args.installedExtensions),
      });
      prompt += installedResult.text;
      section("system.agent.lead.installed_extensions", grown());
    }
  }

  if (args.instructionFiles) {
    const result = await resolveTemplateAsync("system.agent.session_instruction_files", {
      ...args.instructionFiles,
    });
    prompt += result.text;
    section("system.agent.session_instruction_files", grown());
  }

  // J. Agent notes (CLAUDE.md), only when it differs from the generated
  // default. Claude excludes both ~/.claude/CLAUDE.md and /workspace/CLAUDE.md
  // from its memory load (claude-flag-settings.ts), so this is its only copy.
  if (
    hasLocalEnv &&
    args.claudeMd &&
    CLAUDE_MD_INJECT_PROVIDERS.has(provider) &&
    !matchesDefaultClaudeMd(args.claudeMd, defaultsInput)
  ) {
    const budget = Math.min(
      BOOTSTRAP_MAX_CHARS,
      Math.max(0, BOOTSTRAP_TOTAL_MAX_CHARS - prompt.length),
    );
    prompt += truncateSection(
      pointAtSessionInstructions(args.claudeMd, args.instructionFiles),
      "## Your notes (CLAUDE.md)",
      args.instructionFiles?.claudeMdPath ?? claudeMdSourcePath(provider),
      budget,
    );
    const claudeMdChars = grown();
    if (claudeMdChars > 0) {
      parts.push({
        kind: "claude_md",
        id: "claude_md",
        label: "CLAUDE.md (agent notes)",
        chars: claudeMdChars,
      });
    }
  }

  // Claude and pi list installed skills from their local skills tree, outside
  // our prompt. Codex and opencode get the list inside tools_skills, already
  // counted above; a session with no local tree reaches skills through MCP.
  if (hasMcp && hasLocalEnv && nativeSkillDiscovery && args.skillsSummary?.length) {
    parts.push({
      kind: "skills_listing",
      id: "skills_listing",
      label: "skills listing (harness-injected)",
      chars: args.skillsSummary.reduce(
        (sum, skill) => sum + `- ${skill.name}: ${skill.description}\n`.length,
        0,
      ),
      fidelity: "estimate",
    });
  }

  // Blocks start and end with a newline; collapse the seams to one blank line.
  return { prompt: collapseSeams(prompt), parts: parts.filter((part) => part.chars > 0) };
};

/**
 * Split the composite into the persona and its referenced templates.
 * `sections` is the composite rendered with an empty persona, so the persona
 * is the difference in collapsed length and no section is charged for it. The
 * composite's own glue entry absorbs the newlines seam collapsing removed, so
 * the parts sum to `total`, the composite's collapsed length.
 */
function compositeParts(
  compositeEventType: string,
  sections: { text: string; segments?: { templateId: string; chars: number }[] },
  total: number,
): RequestCompositionPartInput[] {
  const personaChars = Math.max(0, total - collapseSeams(sections.text).length);
  const sectionsTotal = total - personaChars;
  const entries = (
    sections.segments ?? [{ templateId: compositeEventType, chars: sectionsTotal }]
  ).map((segment) => ({ ...segment }));
  // Glue first (the seam newlines live there), then the largest sections.
  const glue = entries.filter((entry) => entry.templateId === compositeEventType);
  const rest = entries
    .filter((entry) => entry.templateId !== compositeEventType)
    .sort((a, b) => b.chars - a.chars);
  let excess = entries.reduce((sum, entry) => sum + entry.chars, 0) - sectionsTotal;
  for (const entry of [...glue, ...rest]) {
    if (excess === 0) break;
    const take = excess > 0 ? Math.min(excess, entry.chars) : excess;
    entry.chars -= take;
    excess -= take;
  }

  const parts: RequestCompositionPartInput[] = [];
  if (personaChars > 0) {
    parts.push({
      kind: "persona",
      id: "persona",
      label: "persona (description, SOUL.md, IDENTITY.md)",
      chars: personaChars,
    });
  }
  for (const entry of entries) {
    parts.push({
      kind: "system_section",
      id: entry.templateId,
      label: entry.templateId,
      chars: entry.chars,
    });
  }
  return parts;
}

/**
 * Per-task context that used to close the system prompt: the repository block
 * and the scripts-only Slack note. It rides in the task prompt so the system
 * prompt stays byte-identical across an agent's sessions. Empty when the task
 * has neither.
 */
export const getTaskContextPrompt = async (args: TaskContextPromptArgs): Promise<string> => {
  const { hasMcp, hasLocalEnv, provider, scriptsOnlyMode } = promptFlags(args);
  let prompt = "";

  if (
    args.role !== "lead" &&
    args.slackContext &&
    scriptsOnlyMode &&
    areSlackPromptToolsEnabled(process.env, args.serverCapabilities)
  ) {
    const slackResult = await resolveTemplateAsync("system.agent.scripts_only_mode.slack", {
      slackChannelId: args.slackContext.channelId,
      slackThreadTs: args.slackContext.threadTs ?? "",
    });
    prompt += slackResult.text;
  }

  // Repository. Never truncated except the inlined repo CLAUDE.md.
  if (args.repoContext) {
    const repoResult = await resolveTemplateAsync(
      "system.agent.repository",
      await renderRepositoryVars(args.repoContext, {
        hasMcp,
        hasLocalEnv,
        provider,
        skipRepositoryInstructions: args.skipRepositoryInstructions,
        taskType: args.taskType,
      }),
    );
    prompt += repoResult.text;
  }

  return prompt.replace(/\n{3,}/g, "\n\n").trim();
};

const MAX_LISTED_EXTENSIONS = 15;
const MAX_EXTENSION_TEXT = 90;

/**
 * One short line for each extension, in the order of the names, so that the prompt changes only when the
 * set does. The text comes from the publisher: one line of bounded length.
 */
function renderInstalledExtensions(extensions: { name: string; description: string }[]): string {
  const lines = [...extensions]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .slice(0, MAX_LISTED_EXTENSIONS)
    .map(({ name, description }) => {
      const text = description.replace(/\s+/g, " ").trim();
      const cut = text.slice(0, MAX_EXTENSION_TEXT).replace(/ \S*$/, "");
      const short = text.length > MAX_EXTENSION_TEXT ? `${cut}...` : text;
      return `- \`${name}\`${short && `: ${short}`}`;
    });
  const hidden = extensions.length - lines.length;
  return [...lines, ...(hidden > 0 ? [`- ${hidden} more: call \`extension-list\``] : [])].join(
    "\n",
  );
}

/** True when the skill list includes `name`, or when the list is unknown. */
function hasSkill(skills: { name: string }[] | undefined, name: string): boolean {
  return skills === undefined || skills.some((skill) => skill.name === name);
}

/**
 * Dynamic lines for `system.agent.tools_skills`. The static text lives in the
 * template so operators can override or skip the section; only the lists that
 * depend on the installed skills, MCP servers, and harness are built here.
 */
function renderToolsAndSkillsVars(input: {
  skillsSummary?: { name: string; description: string }[];
  mcpServers?: string[];
  mcpToolsDeferred?: boolean;
  nativeSkillDiscovery: boolean;
  hasLocalEnv: boolean;
  toolDiscovery: string;
}): { skills: string; mcp_servers: string; tool_discovery: string } {
  let section = "";

  const skills = input.skillsSummary ?? [];
  if (skills.length > 0) {
    const discovery =
      "`skill-list` browses the catalog, `skill-search` finds one by intent, `skill-get` reads one.";
    if (input.nativeSkillDiscovery) {
      // Claude and pi read their local skills tree and inject name+description
      // natively, so enumerating here is pure duplication that grows linearly
      // with the installed count.
      const count = skills.length;
      const where = input.hasLocalEnv
        ? "Your harness loads them from its skills directory."
        : "This session has no local skills directory, so reach them through the MCP tools.";
      section += `You have ${count} skill${count === 1 ? "" : "s"} installed. ${where} ${discovery} When a skill matches the task, use it before manual work.\n`;
    } else {
      // Codex and opencode have no native skill system; without this list they
      // have zero ambient awareness that any skill exists.
      const howTo = input.hasLocalEnv
        ? "To use one, read its SKILL.md from your skills directory and follow it."
        : "To use one, read it with `skill-get` and follow it.";
      const lines = skills
        .map((s) => `- ${input.hasLocalEnv ? "/" : ""}${s.name}: ${s.description}`)
        .join("\n");
      section += `Installed skills. ${howTo} When a skill matches the task, use it before manual work.\n\n${lines}\n\n${discovery}\n`;
    }
  }

  const servers = (input.mcpServers ?? []).filter((name) => name.trim().length > 0);
  const mcpLine =
    servers.length > 0
      ? `Connected MCP servers: ${servers.join(", ")}. ${
          input.mcpToolsDeferred
            ? "Load their tools with your harness tool search."
            : "Their tools are in your tool list."
        }\n`
      : "";

  return {
    skills: section,
    mcp_servers: mcpLine,
    tool_discovery: input.toolDiscovery,
  };
}

/**
 * The mergePolicy record's swarm auto-merge line, or "" when the repo has no record.
 * It points at the live record and the guide instead of printing the threshold,
 * classes or risky paths: those are tunable and a prompt copy goes stale.
 */
function renderSwarmAutoMerge(policy: RepoMergePolicy | undefined): string {
  const auto = policy?.autoMerge;
  if (!auto) return "";
  if (!auto.enabled) return "\n- Swarm auto-merge: off";
  return `\n- Swarm auto-merge: on. The swarm auto-merger merges PRs that pass its scoring. The live threshold, classes and risky paths are in this repo's \`mergePolicy.autoMerge\` (\`get-repos\`); process: ${REPO_MERGE_POLICY_DOCS_URL}`;
}

/** Task types whose prompt carries the repository's review guidance in full. */
const REVIEW_TASK_TYPES: ReadonlySet<string> = new Set([
  "review",
  "github-review",
  "github-pr",
  "pr-review",
]);

/**
 * Dynamic parts of `system.agent.repository`. Same split as the tools section:
 * the heading lives in the template, the per-task pieces are built here.
 */
async function renderRepositoryVars(
  repo: RepoContext,
  ctx: {
    hasMcp: boolean;
    hasLocalEnv: boolean;
    provider: string;
    skipRepositoryInstructions?: boolean;
    taskType?: string;
  },
): Promise<Record<string, string>> {
  const vars: Record<string, string> = {
    clone_note: "",
    warning: "",
    repo_claude_md: "",
    auto_stashes: "",
    guidelines: "",
    code_quality: "",
  };

  if (ctx.hasLocalEnv) {
    vars.clone_note = `This task's repository is cloned locally. \`get-repos\` returns the path.${ctx.skipRepositoryInstructions ? "" : " Its `CLAUDE.md` applies inside that directory."}\n`;
  }

  if (repo.warning) {
    vars.warning = `\nWARNING: ${repo.warning}\n`;
  }

  if (
    ctx.hasLocalEnv &&
    !ctx.skipRepositoryInstructions &&
    repo.claudeMd &&
    REPO_CLAUDE_MD_INLINE_PROVIDERS.has(ctx.provider)
  ) {
    // opencode does not load the repo CLAUDE.md natively (unverified), so it
    // is inlined there, capped so it cannot blow the bootstrap budget on its
    // own (Picateclas argv-E2BIG saga, 2026-05-28).
    vars.repo_claude_md =
      `\nThe repository's CLAUDE.md, cloned at \`${repo.clonePath}\`. It applies only inside that directory.\n\n` +
      `${truncateRepoClaudeMd(repo.claudeMd, repo.clonePath, REPO_CLAUDE_MD_MAX_CHARS)}\n`;
  }

  if (ctx.hasLocalEnv && repo.autoStashes && repo.autoStashes.length > 0) {
    const stashes = repo.autoStashes.slice(0, 5).map((stash) => `- ${stash.ref}: ${stash.message}`);
    const olderCount = repo.autoStashes.length - stashes.length;
    if (olderCount > 0) {
      stashes.push(
        `- ...and ${olderCount} older swarm-autostash entries (run git stash list to see all)`,
      );
    }
    vars.auto_stashes = `\nPending auto-stashed work exists in this repo:\n${stashes.join("\n")}\nRestore if relevant with \`git stash apply <ref>\` or \`git stash pop <ref>\`.\n`;
  }

  let section = "";
  const g = repo.guidelines;
  if (g === null || g === undefined) {
    section += `\n### Repository Guidelines\n\nNo repository guidelines are defined. Ask the lead before you push.\n`;
  } else {
    const hasAnyContent =
      g.prChecks.length > 0 ||
      g.mergeChecks.length > 0 ||
      g.review.length > 0 ||
      agentsMayMerge(g) ||
      g.mergePolicy !== undefined;
    if (hasAnyContent) {
      section += `\n### Repository Guidelines\n\n`;
      if (g.prChecks.length > 0) {
        section += `**PR Checks. Run each one before you open a PR. A later fix push reruns a check only when the check says so; the pre-push hook and CI cover the rest:**\n`;
        g.prChecks.forEach((check, i) => {
          section += `${i + 1}. \`${check}\`\n`;
        });
        section += `If a check fails, fix the issue before you push. Never push code with failing checks.\nKeep git hooks on: no \`--no-verify\` or other bypass flag.\n\n`;
      }
      const mergePolicy = await resolveTemplateAsync("system.agent.repository.merge_policy", {
        agents_may_merge: agentsMayMerge(g) ? "allowed" : "not allowed (default)",
        swarm_auto_merge: renderSwarmAutoMerge(g.mergePolicy),
        merge_checks:
          g.mergeChecks.length > 0
            ? `\n- Before merging, verify:\n${g.mergeChecks.map((check) => `  - ${check}`).join("\n")}`
            : "",
      });
      section += `${mergePolicy.text}\n`;
      section += `\n`;
      if (g.review.length > 0 && REVIEW_TASK_TYPES.has(ctx.taskType ?? "")) {
        section += `**Review Guidance:**\n`;
        g.review.forEach((item) => {
          section += `- ${item}\n`;
        });
        section += `\n`;
      } else if (g.review.length > 0) {
        section += `**Review Guidance:** read this repo's \`guidelines.review\` with \`get-repos\` before you review a PR.\n\n`;
      }
    }
  }

  vars.guidelines = section;

  if (ctx.hasMcp) {
    vars.code_quality = `\nLoad the \`code-quality\` skill before your first push, PR or review in a task.\n`;
  }

  return vars;
}

/**
 * Truncate the repo CLAUDE.md to a hard byte budget so it can't blow the
 * bootstrap argv ceiling on its own (Picateclas spawn-OOM, 2026-05-28).
 *
 * The footer is structured as a `[truncated, see <path>/CLAUDE.md for full
 * content]` notice so anyone reading the system prompt knows exactly where
 * the dropped content lives on disk.
 *
 * Exported only for testing.
 */
export function truncateRepoClaudeMd(content: string, clonePath: string, budget: number): string {
  if (content.length <= budget) return content;
  const notice = `\n\n[...truncated, see ${clonePath}/CLAUDE.md for full content]\n`;
  const contentBudget = budget - notice.length;
  if (contentBudget <= 0) return notice.trimStart();
  return content.slice(0, contentBudget) + notice;
}

/** Truncate a section to fit within a character budget, appending a notice if cut */
function truncateSection(
  content: string | undefined,
  header: string,
  sourcePath: string,
  budget: number,
): string {
  if (!content || budget <= 0) return "";

  const fullSection = `\n\n${header}\n\n${content}\n`;
  if (fullSection.length <= budget) return fullSection;

  const headerStr = `\n\n${header}\n\n`;
  const notice = `\n\n[...truncated, see ${sourcePath} for full content]\n`;
  const contentBudget = budget - headerStr.length - notice.length;

  if (contentBudget > 0) {
    return headerStr + content.slice(0, contentBudget) + notice;
  }

  return "";
}
