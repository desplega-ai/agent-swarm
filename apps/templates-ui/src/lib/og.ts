const OG_BASE = "https://www.agent-swarm.dev/api/og";

const MASCOTS = new Set(["lead", "coder", "reviewer", "researcher", "tester", "writer", "night"]);

export function templatesOgUrl({
  title,
  subtitle,
  mascot,
}: {
  title: string;
  subtitle?: string;
  mascot?: string;
}) {
  const params = new URLSearchParams({ title });
  if (subtitle) params.set("subtitle", subtitle);
  if (mascot && MASCOTS.has(mascot)) params.set("mascot", mascot);
  return `${OG_BASE}?${params.toString()}`;
}
