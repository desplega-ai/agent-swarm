export const DASHBOARD_SECTION_IDS = [
  "home",
  "sessions",
  "files",
  "pages",
  "apps",
  "schedules",
  "workflows",
  "approvals",
  "channels",
  "tools",
  "ai-providers",
  "agents",
  "tasks",
  "skills",
  "memory",
  "scripts",
  "usage",
  "people",
  "roles",
  "configuration",
  "extensions",
  "runtime-pools",
  "repos",
  "debug",
  "secrets",
  "templates",
  "playground",
  "fetch-credentials",
] as const;

export type DashboardSectionId = (typeof DASHBOARD_SECTION_IDS)[number];

export function isSectionId(value: unknown): value is DashboardSectionId {
  return DASHBOARD_SECTION_IDS.some((id) => id === value);
}

export const LEGACY_OPEN_SECTIONS = [
  "home",
  "sessions",
  "files",
  "pages",
  "apps",
  "approvals",
  "agents",
  "tasks",
] as const satisfies readonly DashboardSectionId[];
