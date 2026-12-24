import pkg from "../../../package.json";

const PKG_NAME = pkg.name;
const SERVER_NAME = (pkg as { config?: { name?: string } }).config?.name ?? "agent-swarm";

export { SERVER_NAME };

export const createDefaultSettingsLocal = () => ({
  permissions: {
    allow: [] as string[],
  },
  enableAllProjectMcpServers: false,
  enabledMcpjsonServers: [] as string[],
  hooks: {} as Record<string, unknown>,
});

export const createDefaultMcpJson = () => ({
  mcpServers: {} as Record<string, unknown>,
});

const hookEvents = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "Stop",
];
const hookCommand = `bunx ${PKG_NAME}@latest hook`;

/** Preserve project matcher groups and their order across repeated connections. */
export function mergeSwarmHooks(existing: unknown) {
  if (existing != null && (typeof existing !== "object" || Array.isArray(existing))) {
    throw new Error("Expected an object for hooks in .claude/settings.local.json");
  }
  const hooks: Record<string, unknown> = { ...existing };
  for (const event of hookEvents) {
    const groups = hooks[event] ?? [];
    if (!Array.isArray(groups)) {
      throw new Error(`Expected an array for hooks.${event} in .claude/settings.local.json`);
    }
    const installed = groups.some(
      (group) =>
        (!group?.matcher || group.matcher === "*") &&
        Array.isArray(group?.hooks) &&
        group.hooks.some(
          (hook: { type?: string; command?: string }) =>
            hook?.type === "command" && hook.command === hookCommand,
        ),
    );
    if (!installed) {
      hooks[event] = [
        ...groups,
        { matcher: "*", hooks: [{ type: "command", command: hookCommand }] },
      ];
    }
  }
  return hooks;
}
