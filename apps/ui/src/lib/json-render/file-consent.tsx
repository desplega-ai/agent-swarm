/**
 * The viewer's consent for `PageFrame.files`.
 *
 * The app chooses the paths and writes the page, and the page reads each file
 * with the viewer's own agent-fs account. A page can also send what it reads to
 * another site: a CSP cannot stop that, because a frame can always navigate
 * itself. So the viewer allows each file once per app, before the page loads.
 */

import { Lock } from "lucide-react";
import { type ReactNode, useState } from "react";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import type { AgentFsContextValue } from "@/contexts/agent-fs-context";
import { deriveStorageKey } from "@/hooks/use-dismissible-card-key";
import { getConfig } from "@/lib/config";

/** Read once per key from localStorage. It also serves a browser that blocks storage. */
const allowed = new Map<string, Set<string>>();

/** One person's consent for one app and one drive. Null until agent-fs is connected. */
export function fileConsentKey(agentFs: AgentFsContextValue | null, appId: string): string | null {
  const { credential, orgId, driveId } = agentFs ?? {};
  if (!credential || !orgId || !driveId) return null;
  return deriveStorageKey(
    getConfig().apiUrl,
    `app-files:${credential.userId}:${appId}:${orgId}/${driveId}`,
  );
}

export function isFileAllowed(key: string | null, path: string): boolean {
  return key !== null && allowedPaths(key).has(path);
}

function allowedPaths(key: string): Set<string> {
  let paths = allowed.get(key);
  if (!paths) {
    paths = new Set(storedPaths(key));
    allowed.set(key, paths);
  }
  return paths;
}

function storedPaths(key: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(stored) ? stored.filter((path) => typeof path === "string") : [];
  } catch {
    return [];
  }
}

function allowFiles(key: string, files: readonly string[]): void {
  const paths = allowedPaths(key);
  for (const path of files) paths.add(path);
  try {
    localStorage.setItem(key, JSON.stringify([...paths]));
  } catch {
    // Storage is blocked or full: the consent lasts until the dashboard reloads.
  }
}

/** Renders `children` once the viewer allowed the app to read every one of `files`. */
export function FileConsentGate({
  consentKey,
  files,
  children,
}: {
  consentKey: string | null;
  files: readonly string[];
  children: ReactNode;
}) {
  const [, setAllowedAt] = useState(0);
  const missing = files.filter((path) => !isFileAllowed(consentKey, path));
  if (missing.length === 0) return children;
  const one = missing.length === 1;
  return (
    <EmptyState
      compact
      icon={Lock}
      title={`Allow this app to read ${one ? "this file" : `these ${missing.length} files`}?`}
      description={
        <>
          <span className="block max-h-40 overflow-auto break-all font-mono text-foreground">
            {missing.map((path) => (
              <span key={path} className="block">
                {path}
              </span>
            ))}
          </span>
          <span className="mt-1 block max-w-sm">
            The app reads {one ? "it" : "them"} with your agent-fs account and can send the content
            to other sites. Allow only an app that you trust.
          </span>
        </>
      }
      action={
        <Button
          size="sm"
          disabled={consentKey === null}
          onClick={() => {
            if (consentKey === null) return;
            allowFiles(consentKey, missing);
            setAllowedAt((count) => count + 1);
          }}
        >
          Allow
        </Button>
      }
    />
  );
}
