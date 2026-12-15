import { z } from "zod";
import type { TemplateConfig } from "../../templates/schema";
import { type AgentProfilePayload, AgentProfilePayloadSchema } from "../types";
import { isSafeBundlePath } from "./bundle-path";

export const PROFILE_FILE_KEYS = [
  "claudeMd",
  "soulMd",
  "identityMd",
  "toolsMd",
  "heartbeatMd",
  "setupScript",
] as const;

// The template registry permits omitted file keys, including Coder's heartbeatMd.
const filePath = z.string().min(1).refine(isSafeBundlePath).nullable().optional();
type ProfileConfig = Omit<TemplateConfig, "files"> & { files: Partial<TemplateConfig["files"]> };
const TemplateConfigSchema = z
  .object({
    name: z.string().min(1),
    displayName: z.string(),
    description: z.string(),
    version: z.string(),
    category: z.enum(["official", "community"]),
    icon: z.string(),
    author: z.string(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    agentDefaults: z
      .object({
        role: z.string().min(1),
        capabilities: z.array(z.string()),
        maxTasks: z.number().int().min(1).max(100),
        isLead: z.literal(false).optional(),
      })
      .strict(),
    files: z
      .object({
        claudeMd: filePath,
        soulMd: filePath,
        identityMd: filePath,
        toolsMd: filePath,
        heartbeatMd: filePath,
        setupScript: filePath,
      })
      .strict(),
  })
  .strict() satisfies z.ZodType<ProfileConfig>;

export function profileSourceFiles(rawConfig: string): string[] {
  const { files } = TemplateConfigSchema.parse(JSON.parse(rawConfig));
  return PROFILE_FILE_KEYS.flatMap((key) => (files[key] ? [files[key]] : []));
}

/** Resolve only files declared by the template config inside its bundle directory. */
export function parseAgentProfile(
  dir: string,
  files: Record<string, string>,
): { payload: AgentProfilePayload; paths: string[] } {
  const configPath = `${dir}/config.json`;
  if (files[configPath] === undefined) throw new Error(`Profile config is missing: ${configPath}`);
  const config = TemplateConfigSchema.parse(JSON.parse(files[configPath]));
  const paths = [configPath];
  const contents = {} as AgentProfilePayload["files"];
  for (const key of PROFILE_FILE_KEYS) {
    const path = config.files[key];
    if (path == null) {
      contents[key] = "";
      continue;
    }
    const fullPath = `${dir}/${path}`;
    if (files[fullPath] === undefined) throw new Error(`Profile file is missing: ${fullPath}`);
    paths.push(fullPath);
    contents[key] = files[fullPath];
  }
  return {
    payload: AgentProfilePayloadSchema.parse({
      sourceTemplateName: config.name,
      description: config.description,
      agentDefaults: { ...config.agentDefaults, isLead: false },
      files: contents,
    }),
    paths,
  };
}
