import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_PROFILE_NAME_RESERVE, parseAgentProfile } from "./agent-profiles";
import { agentProfileHash } from "./hashes";
import { AGENT_PROFILE_FILE_BUDGETS, type ExtensionManifest } from "./schemas";
import { validateBundleStructure } from "./validate";

const CODER_DIR = join(import.meta.dir, "../../../templates/official/coder");

/** The official Coder template, as a bundle directory `profiles/coder`. */
function coderFiles(dir = "profiles/coder"): Record<string, string> {
  return Object.fromEntries(
    readdirSync(CODER_DIR).map((file) => [
      `${dir}/${file}`,
      readFileSync(join(CODER_DIR, file), "utf8"),
    ]),
  );
}

const manifest = (profiles: ExtensionManifest["assets"]["agentProfiles"]): ExtensionManifest => ({
  name: "worker-profiles",
  description: "Worker profiles",
  version: "1.0.0",
  runtime: "api",
  assets: { hooks: "hooks.ts", agentProfiles: profiles },
});

const hooks = { "hooks.ts": "export default () => {};\n" };

describe("parseAgentProfile", () => {
  test("reads the official Coder template as inert text", () => {
    const files = coderFiles();
    const { payload, paths } = parseAgentProfile("profiles/coder", files);
    expect(payload.sourceTemplateName).toBe("coder");
    expect(payload.agentDefaults).toEqual({
      role: "worker",
      capabilities: ["implementation", "typescript", "git", "testing"],
      maxTasks: 3,
    });
    // The Coder config omits heartbeatMd: the field is empty.
    expect(payload.files.heartbeatMd).toBe("");
    expect(payload.files.claudeMd).toBe(files["profiles/coder/CLAUDE.md"]!);
    expect(payload.files.setupScript).toBe(files["profiles/coder/start-up.sh"]!);
    expect(paths.sort()).toEqual(Object.keys(files).sort());
    // Same content, same hash; any change in the text changes it.
    const spec = { name: "worker-profiles-coder", description: payload.description, payload };
    expect(agentProfileHash(spec)).toBe(agentProfileHash(structuredClone(spec)));
    expect(
      agentProfileHash({
        ...spec,
        payload: { ...payload, files: { ...payload.files, soulMd: "x" } },
      }),
    ).not.toBe(agentProfileHash(spec));
  });

  test("refuses a missing config or file, an unknown key, a lead role and Lead status", () => {
    const files = coderFiles();
    const config = JSON.parse(files["profiles/coder/config.json"]!);
    const withConfig = (value: unknown) => ({
      ...files,
      "profiles/coder/config.json": JSON.stringify(value),
    });
    expect(() => parseAgentProfile("profiles/other", files)).toThrow("config.json is missing");
    const { "profiles/coder/SOUL.md": _soul, ...noSoul } = files;
    expect(() => parseAgentProfile("profiles/coder", noSoul)).toThrow("SOUL.md is missing");
    expect(() =>
      parseAgentProfile("profiles/coder", withConfig({ ...config, secretKey: "x" })),
    ).toThrow("config.json");
    expect(() =>
      parseAgentProfile(
        "profiles/coder",
        withConfig({ ...config, agentDefaults: { ...config.agentDefaults, role: "Lead" } }),
      ),
    ).toThrow("worker role");
    expect(() =>
      parseAgentProfile(
        "profiles/coder",
        withConfig({ ...config, agentDefaults: { ...config.agentDefaults, isLead: true } }),
      ),
    ).toThrow("config.json");
    expect(() =>
      parseAgentProfile(
        "profiles/coder",
        withConfig({ ...config, files: { ...config.files, soulMd: "../SOUL.md" } }),
      ),
    ).toThrow("config.json");
    expect(() => parseAgentProfile("profiles/coder", withConfig("not an object"))).toThrow(
      "config.json",
    );
  });

  test("refuses a file that a new worker would refuse: identity budgets and heartbeat dates", () => {
    const files = coderFiles();
    const config = JSON.parse(files["profiles/coder/config.json"]!);
    const parse = (edit: Record<string, string>) =>
      parseAgentProfile("profiles/coder", { ...files, ...edit });
    // Each budget is the largest size that installs.
    const budgeted = {
      soulMd: "profiles/coder/SOUL.md",
      identityMd: "profiles/coder/IDENTITY.md",
      claudeMd: "profiles/coder/CLAUDE.md",
      toolsMd: "profiles/coder/TOOLS.md",
    } as const;
    for (const [field, path] of Object.entries(budgeted)) {
      const budget = AGENT_PROFILE_FILE_BUDGETS[field as keyof typeof budgeted];
      expect(parse({ [path]: "a".repeat(budget) }).payload.files[field as "soulMd"]).toHaveLength(
        budget,
      );
      expect(() => parse({ [path]: "a".repeat(budget + 1) })).toThrow(
        `files.${field}: at most ${budget} characters`,
      );
    }
    // The budget counts the text rendered for the longest worker: {{agent.name}} reserves
    // AGENT_PROFILE_NAME_RESERVE characters, a token that renders nothing counts nothing.
    const name = "{{agent.name}}";
    const fits = name + "a".repeat(20_000 - AGENT_PROFILE_NAME_RESERVE);
    expect(parse({ "profiles/coder/CLAUDE.md": fits }).payload.files.claudeMd).toBe(fits);
    expect(() =>
      parse({ "profiles/coder/CLAUDE.md": `${name}${"a".repeat(20_000 - name.length)}` }),
    ).toThrow("files.claudeMd: at most 20000 characters once rendered for a new worker");
    expect(() =>
      parse({ "profiles/coder/SOUL.md": `{{ agent.name }}${"a".repeat(9_950)}` }),
    ).toThrow("files.soulMd: at most 10000 characters once rendered");
    expect(
      parse({ "profiles/coder/CLAUDE.md": `{{task.id}}${"a".repeat(19_989)}` }).payload,
    ).toBeDefined();
    // A heartbeat file: each tracked item needs a pin or a DELETE date.
    const withHeartbeat = (text: string, description = config.description) =>
      parseAgentProfile("profiles/coder", {
        ...files,
        "profiles/coder/config.json": JSON.stringify({
          ...config,
          description,
          files: { ...config.files, heartbeatMd: "HEARTBEAT.md" },
        }),
        "profiles/coder/HEARTBEAT.md": text,
      });
    const dated =
      "# Heartbeat\n\n## Tracked Items\n\n- **Report** DELETE 01-31\n- 📌 **Inbox**\n\n## Notes\n\nfree text\n";
    expect(withHeartbeat(dated).payload.files.heartbeatMd).toBe(dated);
    expect(() =>
      withHeartbeat("## Tracked Items\n- **Report** DELETE 01-31\n- **Undated** follow up\n"),
    ).toThrow("files.heartbeatMd: a new worker requires DELETE <MM-DD>");
    // The rendered text counts too: here the description adds an undated item.
    const rendered = "## Tracked Items\n- **Report** DELETE 01-31 {{agent.description}}\n";
    expect(withHeartbeat(rendered, "Coder").payload.files.heartbeatMd).toBe(rendered);
    expect(() => withHeartbeat(rendered, "Coder\n- **Undated** follow up")).toThrow(
      "files.heartbeatMd: a new worker requires DELETE <MM-DD>",
    );
  });
});

describe("validateBundleStructure with agent profiles", () => {
  test("accepts a profile and only the files its config declares", () => {
    const profiles = [{ name: "worker-profiles-coder", dir: "profiles/coder" }];
    expect(
      validateBundleStructure({
        manifest: manifest(profiles),
        files: { ...hooks, ...coderFiles() },
      }),
    ).toMatchObject({ ok: true });
    const extra = validateBundleStructure({
      manifest: manifest(profiles),
      files: { ...hooks, ...coderFiles(), "profiles/coder/notes.md": "not declared" },
    });
    expect(extra).toEqual({
      ok: false,
      diagnostics: [
        "Files not referenced by the manifest are not allowed: profiles/coder/notes.md",
      ],
    });
    const missing = validateBundleStructure({ manifest: manifest(profiles), files: hooks });
    expect(missing.ok).toBe(false);
  });

  test("refuses a name without the prefix, a duplicate name and overlapping directories", () => {
    const files = { ...hooks, ...coderFiles() };
    const unprefixed = validateBundleStructure({
      manifest: manifest([{ name: "coder", dir: "profiles/coder" }]),
      files,
    });
    expect(unprefixed).toMatchObject({ ok: false });
    expect(JSON.stringify(unprefixed)).toContain('must start with \\"worker-profiles-\\"');
    const duplicate = validateBundleStructure({
      manifest: manifest([
        { name: "worker-profiles-coder", dir: "profiles/coder" },
        { name: "worker-profiles-coder", dir: "profiles/coder" },
      ]),
      files,
    });
    expect(JSON.stringify(duplicate)).toContain("duplicate agent-profile name");
    const nested = validateBundleStructure({
      manifest: manifest([
        { name: "worker-profiles-coder", dir: "profiles/coder" },
        { name: "worker-profiles-all", dir: "profiles" },
      ]),
      files,
    });
    expect(nested).toMatchObject({ ok: false });
    expect(JSON.stringify(nested)).toContain("overlaps");
  });
});
