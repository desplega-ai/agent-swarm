import { describe, expect, test } from "bun:test";
import { generateCompose } from "../commands/onboard/compose-generator.ts";
import { INITIAL_STATE, type OnboardState } from "../commands/onboard/types.ts";
import { BASELINE_CASES } from "./fixtures/onboard/baseline-states.ts";

function makeState(overrides: Partial<OnboardState>): OnboardState {
  return { ...INITIAL_STATE, ...overrides };
}

describe("generateCompose", () => {
  // ── Dev preset: 1 lead + 2 coders ──

  const devState = makeState({
    presetId: "dev",
    services: [
      { template: "official/lead", displayName: "Lead", count: 1, role: "lead", isLead: true },
      { template: "official/coder", displayName: "Coder", count: 2, role: "coder" },
    ],
    agentIds: {
      lead: "aaa-lead-id",
      "worker-coder-1": "bbb-coder-1",
      "worker-coder-2": "ccc-coder-2",
    },
    apiKey: "example-test-api-key",
    claudeOAuthToken: "example-test-oauth",
  });

  test("static example never mounts a named volume over /app", async () => {
    const yaml = await Bun.file(
      new URL("../../docker-compose.example.yml", import.meta.url),
    ).text();
    const doc = Bun.YAML.parse(yaml) as {
      services: Record<string, { volumes?: string[] }>;
    };

    // A named volume copies image content once and then shadows that path, so
    // an `:/app` mount freezes the image's migrations/ and package.json while
    // the binary upgrades. Only /app/data must persist.
    for (const [name, service] of Object.entries(doc.services)) {
      for (const mount of service.volumes ?? []) {
        expect(`${name}: ${mount}`).not.toMatch(/:\/app$/);
      }
    }
    expect(doc.services.api?.volumes).toEqual(["swarm_api_data:/app/data"]);
  });

  test.each([
    {
      provider: "openai" as const,
      harness: "codex" as const,
      expected: ["HARNESS_PROVIDER=", "OPENAI_API_KEY"],
    },
    {
      provider: "openrouter" as const,
      harness: "pi" as const,
      expected: ["HARNESS_PROVIDER=", "OPENROUTER_API_KEY", "MODEL_OVERRIDE"],
    },
  ])("passes $provider runtime variables to every agent service", ({
    provider,
    harness,
    expected,
  }) => {
    const yaml = generateCompose({ ...devState, provider, harness });
    const agentServices = `  lead:${yaml.split("\n  lead:")[1]}`;
    for (const variable of expected) {
      expect(agentServices.split("\n").filter((line) => line.includes(variable))).toHaveLength(3);
    }
  });

  test.each([
    { provider: "openai" as const, harness: "codex" as const, variable: "OPENAI_API_KEY" },
    { provider: "openrouter" as const, harness: "pi" as const, variable: "OPENROUTER_API_KEY" },
  ])("passes $provider credentials to the API for workflow LLM nodes", ({
    provider,
    harness,
    variable,
  }) => {
    const yaml = generateCompose({ ...devState, provider, harness });
    const apiService = yaml.split("\n  lead:")[0];
    expect(apiService).toContain(variable);
  });

  test("every published port takes its host address from AGENT_SWARM_BIND_ADDRESS", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Docker Compose env var syntax
    const prefix = '"${AGENT_SWARM_BIND_ADDRESS:+${AGENT_SWARM_BIND_ADDRESS:-}:}';
    const yaml = generateCompose({ ...devState, bundleAgentFs: true });
    const published = yaml.match(/^ {6}- "[^"]*:30(?:13|00)"$/gm) ?? [];
    // swarm-api plus three agents; agent-fs and tei publish nothing.
    expect(published).toHaveLength(4);
    for (const line of published) {
      // Blank or unset keeps Compose's default (every interface) without an unset-variable warning.
      expect(line).toContain(prefix);
    }
    expect(yaml).toContain(`${prefix}3013:3013"`);
  });
});

describe("generateCompose with the agent-fs bundle flag", () => {
  const serviceHeaders = (yaml: string) =>
    yaml.split("\nvolumes:\n")[0]?.match(/^ {2}[a-z][\w-]+:$/gm) ?? [];
  const serviceBlock = (yaml: string, name: string) =>
    yaml.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[a-z][\w-]+:\n|\nvolumes:\n/)[0] ?? "";

  for (const { name, state } of BASELINE_CASES) {
    test(`flag off: ${name} compose equals the pre-bundle output`, async () => {
      const expected = await Bun.file(
        new URL(`./fixtures/onboard/${name}.compose.yml.txt`, import.meta.url),
      ).text();
      const yaml = generateCompose(state);
      expect(yaml).toBe(expected);
      for (const s of ["agent-fs", "tei", "COMB_ENABLED", "EMBEDDING_", "AGENT_FS_"]) {
        expect(yaml).not.toContain(s);
      }
    });
  }

  for (const { name, state } of BASELINE_CASES) {
    test(`flag on: ${name} adds agent-fs and tei without changing the rest`, () => {
      const off = generateCompose(state);
      const yaml = generateCompose({ ...state, bundleAgentFs: true });
      const agents = serviceHeaders(off).filter((h) => h !== "  swarm-api:");

      expect(serviceHeaders(yaml)).toEqual([...serviceHeaders(off), "  agent-fs:", "  tei:"]);
      expect(yaml).toMatch(/\n {2}agent_fs_data:\n {2}tei_data:\n$/);
      expect(yaml.match(/^ {4}pull_policy: /gm)).toHaveLength(agents.length + 3);
      expect(yaml.match(new RegExp(`pull_policy: ${state.pullPolicy}`, "g"))).toHaveLength(
        agents.length + 3,
      );

      // Every line of the flag-off output survives, in order.
      const onLines = yaml.split("\n");
      let cursor = 0;
      for (const line of off.split("\n")) {
        const found = onLines.indexOf(line, cursor);
        expect(found).toBeGreaterThanOrEqual(cursor);
        cursor = found + 1;
      }

      // API: proxy, Comb, dashboard links, TEI memory with quoted prefixes.
      const api = serviceBlock(yaml, "swarm-api");
      for (const line of [
        "      - AGENT_FS_API_URL=http://agent-fs:7433",
        "      - AGENT_FS_PROXY=true",
        "      - COMB_ENABLED=true",
        "      - AGENT_FS_LINK_TARGET=dashboard",
        "      - EMBEDDING_API_BASE_URL=http://tei:80/v1",
        "      - EMBEDDING_MODEL=nomic-ai/nomic-embed-text-v1.5",
        "      - EMBEDDING_API_KEY=local-tei",
        '      - "EMBEDDING_QUERY_PREFIX=search_query: "',
        '      - "EMBEDDING_DOCUMENT_PREFIX=search_document: "',
      ]) {
        expect(api.split("\n")).toContain(line);
      }
      expect(api).toContain(
        "    depends_on:\n      agent-fs:\n        condition: service_healthy\n      tei:\n        condition: service_started\n",
      );

      // Every agent reaches agent-fs and builds dashboard links.
      expect(yaml.match(/^ {6}- AGENT_FS_API_URL=http:\/\/agent-fs:7433$/gm)).toHaveLength(
        agents.length + 1,
      );
      for (const header of agents) {
        const agent = serviceBlock(yaml, header.trim().slice(0, -1));
        expect(agent).toContain("      - AGENT_FS_API_URL=http://agent-fs:7433\n");
        expect(agent).toContain("      - APP_URL=https://app.agent-swarm.dev\n");
        expect(agent).toContain("      - AGENT_FS_LINK_TARGET=dashboard\n");
      }

      // agent-fs: local disk, no MinIO, no host port.
      const afs = serviceBlock(yaml, "agent-fs");
      expect(afs).toContain("AGENT_FS_STORAGE_PROVIDER=local");
      expect(afs).toContain("AGENT_FS_LOCAL_ROOT=/data/storage");
      expect(afs).toContain("      - agent_fs_data:/data");
      expect(afs).toContain(
        `AGENT_FS_PUBLIC_URL=\${PUBLIC_MCP_BASE_URL:-http://localhost:${state.apiPort || 3013}}/agentfs`,
      );
      expect(afs).toContain("node -e");
      expect(afs).not.toContain("ports:");

      // tei: no host port, the OOM and batch flags, a 2 GB cap.
      const tei = serviceBlock(yaml, "tei");
      expect(tei).toContain(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Docker Compose env var syntax
        'image: "${TEI_IMAGE:-ghcr.io/huggingface/text-embeddings-inference:cpu-1.9.4}"',
      );
      expect(tei).toContain('"--max-batch-tokens", "2048"');
      expect(tei).toContain('"--max-client-batch-size", "256"');
      expect(tei).toContain("mem_limit: 2g");
      expect(tei).not.toContain("ports:");

      expect(yaml).not.toContain("minio");
      expect(yaml).not.toContain("platform:");
      expect(yaml).not.toContain("EMBEDDING_DIMENSIONS");
    });
  }
});
