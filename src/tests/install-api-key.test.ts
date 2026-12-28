import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type ComposeConfig,
  generateApiKey,
  generateCompose,
  generateEnv,
} from "../../apps/templates-ui/src/lib/compose-generator";

// A new install gets its own API key: generated, or blank with a compose file that refuses to start.
const ROOT = join(import.meta.dir, "..", "..");
const readRepoFile = (path: string) => Bun.file(join(ROOT, path)).text();

const REQUIRED_API_KEY = /^\$\{API_KEY:\?[^}]*openssl rand -hex 32[^}]*\}$/;

const config: ComposeConfig = {
  services: [
    { template: "official/lead", displayName: "Lead", count: 1, role: "lead", isLead: true },
    { template: "official/coder", displayName: "Coder", count: 2, role: "coder" },
  ],
  apiImage: "api",
  workerImage: "worker",
  startingPort: 3020,
  integrations: { slack: false, github: false, gitlab: false, sentry: false },
};

/** The API_KEY value of every service that has one. */
function apiKeyValues(compose: string): string[] {
  const { services } = Bun.YAML.parse(compose) as {
    services: Record<string, { environment?: string[] | Record<string, string> }>;
  };
  return Object.values(services)
    .flatMap(({ environment = [] }) =>
      Array.isArray(environment)
        ? environment
        : Object.entries(environment).map(([name, value]) => `${name}=${value}`),
    )
    .filter((entry) => entry.startsWith("API_KEY="))
    .map((entry) => entry.slice("API_KEY=".length));
}

describe("API key of a new install", () => {
  test("the Templates Builder writes the generated key to .env and requires it in compose", () => {
    const key = generateApiKey();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(generateApiKey()).not.toBe(key);
    expect(generateEnv(config, key)).toMatch(new RegExp(`^API_KEY=${key}$`, "m"));

    const compose = generateCompose(config);
    expect(compose).not.toContain(key);
    const values = apiKeyValues(compose);
    expect(values).toHaveLength(4);
    for (const value of values) expect(value).toMatch(REQUIRED_API_KEY);
  });

  test.each([
    ".env.docker.example",
    ".env.docker-devin.example",
    "DEPLOYMENT.md",
    "docs-site/content/docs/(documentation)/guides/deployment.mdx",
    "docs-site/content/docs/(documentation)/guides/kubernetes.mdx",
    "docs-site/content/docs/(documentation)/guides/multi-runtime-agents.mdx",
  ])("%s leaves API_KEY blank and names the generator", async (path) => {
    const text = await readRepoFile(path);
    // Nothing after the `=`: Compose reads an inline comment after a blank value as the value.
    expect(text.match(/^API_KEY=.*$/gm)).toEqual(["API_KEY="]);
    expect(text).toContain("openssl rand -hex 32");
  });

  test.each([
    "docker-compose.example.yml",
    "docker-compose.local.yml",
    "docker-compose.scripts-only.yml",
  ])("%s refuses to start without API_KEY", async (path) => {
    const values = apiKeyValues(await readRepoFile(path));
    expect(values.length).toBeGreaterThan(1);
    for (const value of values) expect(value).toMatch(REQUIRED_API_KEY);
  });
});
