import { AgentFsProvider } from "./agent-fs-provider";
import { LocalFsProvider } from "./local-fs-provider";
import type { FileStorageProvider } from "./provider";

let memoizedProvider: FileStorageProvider | null = null;

export function getFileStorageProvider(): FileStorageProvider {
  if (!memoizedProvider) {
    memoizedProvider = selectProvider();
  }
  return memoizedProvider;
}

export function selectProvider(): FileStorageProvider {
  if (
    process.env.AGENT_FS_API_URL &&
    (process.env.API_AGENT_FS_API_KEY || process.env.AGENT_FS_API_KEY) &&
    (process.env.AGENT_FS_DEFAULT_ORG_ID || process.env.AGENT_FS_SHARED_ORG_ID) &&
    process.env.AGENT_FS_DEFAULT_DRIVE_ID
  ) {
    return new AgentFsProvider();
  }
  return new LocalFsProvider();
}

let inFlightProvisioning: Promise<void> | null = null;

/**
 * Re-attempt shared agent-fs provisioning on demand when AGENT_FS_API_URL is
 * configured but the memoized provider is still local-fs (for example after a
 * boot seeder ECONNREFUSED race). Coalesces concurrent callers.
 */
export async function ensureFileStorageProvider(): Promise<FileStorageProvider> {
  const current = getFileStorageProvider();
  if (current.id !== "local-fs" || !process.env.AGENT_FS_API_URL?.trim()) {
    return current;
  }
  if (!inFlightProvisioning) {
    inFlightProvisioning = (async () => {
      try {
        const { resolveAgentFsSharedContext } = await import("../be/seed/agent-fs-provision");
        await resolveAgentFsSharedContext();
      } catch {
        // Best-effort: callers decide whether to fall back or fail closed.
      } finally {
        inFlightProvisioning = null;
      }
    })();
  }
  await inFlightProvisioning;
  return getFileStorageProvider();
}

/**
 * Drop the memoized provider so the next `getFileStorageProvider()` re-runs
 * selection against current `process.env`. Needed by the config reload path:
 * agent-fs provisioning can land AFTER the first fs request memoized
 * `local-fs` (e.g. cloud swarms where the boot seeder had no
 * AGENT_FS_API_URL yet), and without a reset the process is stuck on the
 * wrong provider until restart.
 */
export function resetFileStorageProvider(): void {
  memoizedProvider = null;
}

export function resetFileStorageProviderForTests(): void {
  resetFileStorageProvider();
}
