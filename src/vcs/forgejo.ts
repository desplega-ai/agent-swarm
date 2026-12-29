// Only deployment configuration may choose a credential destination. In
// particular an admin saving a new URL cannot redirect a previously saved PAT.
export function forgejoOrigin(value = process.env.FORGEJO_URL): string | null {
  const pin = process.env.FORGEJO_ALLOWED_ORIGIN?.replace(/\/$/, "");
  if (!pin || value?.replace(/\/$/, "") !== pin || !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(pin))
    return null;
  const url = URL.parse(pin);
  if (
    !url ||
    url.origin !== pin ||
    url.hostname.endsWith(".") ||
    /^\d+(?:\.\d+)*$/.test(url.hostname)
  )
    return null;
  const host = url.hostname;
  if (
    [
      "localhost",
      "github.com",
      "www.github.com",
      "gitlab.com",
      "bitbucket.org",
      "dev.azure.com",
      "metadata.google.internal",
      URL.parse(process.env.GITHUB_URL ?? "")?.hostname,
      URL.parse(process.env.GITLAB_URL ?? "")?.hostname,
    ].includes(host) ||
    host.endsWith(".visualstudio.com")
  )
    return null;
  return pin;
}
export function validForgejoRepo(repo: string): boolean {
  return (
    /^[a-zA-Z0-9_-][\w.-]{0,99}\/[a-zA-Z0-9_-][\w.-]{0,99}$/.test(repo) && !repo.endsWith(".git")
  );
}

export function forgejoRepo(url: string): string | null {
  const origin = forgejoOrigin();
  if (!origin || !url.startsWith(`${origin}/`)) return null;
  const repo = url
    .slice(origin.length + 1)
    .replace(/\/$/, "")
    .replace(/\.git$/, "");
  return validForgejoRepo(repo) ? repo : null;
}
