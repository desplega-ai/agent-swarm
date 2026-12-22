export type InstalledExtension = { name: string; description: string };

/**
 * The extensions that are on, for the Lead prompt. The built-in groups are left out: they are the
 * swarm itself. Undefined when the API gave no list (an error, or an older server), so that the
 * caller keeps the list it has.
 *
 * The description is there only while the newest version is the active one: the row takes the text of
 * a staged version, which a worker can write and nobody approved yet. It must not reach the prompt.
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
      extensions: (InstalledExtension & {
        enabled: boolean;
        source?: string;
        version: number;
        activeVersion: number;
      })[];
    };
    return extensions
      .filter((extension) => extension.enabled && extension.source !== "builtin")
      .map(({ name, description, version, activeVersion }) => ({
        name,
        description: version === activeVersion ? description : "",
      }));
  } catch {
    return undefined;
  }
}
