export type InstalledExtension = { name: string; description: string };

/**
 * The extensions that are on, for the Lead prompt. The built-in groups are left out: they are the
 * swarm itself. Undefined when the API gave no list (an error, or an older server), so that the
 * caller keeps the list it has.
 */
export async function fetchInstalledExtensions(
  apiUrl: string,
  apiKey: string,
  agentId: string,
): Promise<InstalledExtension[] | undefined> {
  const headers: Record<string, string> = { "X-Agent-ID": agentId };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  try {
    const response = await fetch(`${apiUrl}/api/extensions`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return undefined;
    const { extensions } = (await response.json()) as {
      extensions: (InstalledExtension & { enabled: boolean; source?: string })[];
    };
    return extensions
      .filter((extension) => extension.enabled && extension.source !== "builtin")
      .map(({ name, description }) => ({ name, description }));
  } catch {
    return undefined;
  }
}
