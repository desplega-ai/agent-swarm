import { Link } from "react-router-dom";
import { useExtensions } from "@/api/hooks/use-extensions";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { extensionCreatorId, extensionHref } from "@/lib/managed-assets";
import { cn } from "@/lib/utils";
import { AgentLink } from "./agent-link";

/**
 * The extension that created a task, or null for an agent creator. The label has the
 * extension's name when the viewer may open the extension page, else its short ID. `href` is
 * null when the viewer may not open that page.
 */
export function useExtensionCreator(
  creatorAgentId: string | null | undefined,
): { label: string; href: string | null } | null {
  const canSeeHref = useCanSeeHref();
  const extensionId = extensionCreatorId(creatorAgentId);
  const href = extensionId ? extensionHref(extensionId) : null;
  const visible = !!href && canSeeHref(href);
  // One cached list for every creator on the page (the settings page shares it).
  const { data: extensions } = useExtensions({ enabled: visible });
  if (!extensionId) return null;
  const name = extensions?.find((extension) => extension.id === extensionId)?.name;
  return {
    label: `extension ${name ?? `${extensionId.slice(0, 8)}\u2026`}`,
    href: visible ? href : null,
  };
}

/** A task's creator: a link to the agent, or to the extension that created the task. */
export function TaskCreatorLink({
  creatorAgentId,
  className,
}: {
  creatorAgentId: string;
  className?: string;
}) {
  const extension = useExtensionCreator(creatorAgentId);
  if (!extension) return <AgentLink agentId={creatorAgentId} className={className} />;
  if (!extension.href) {
    return <span className={cn("font-mono text-xs", className)}>{extension.label}</span>;
  }
  return (
    <Link
      to={extension.href}
      className={cn("text-primary hover:underline font-mono text-xs", className)}
    >
      {extension.label}
    </Link>
  );
}
