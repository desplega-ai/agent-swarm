import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildPricingSeedRows } from "../be/seed-pricing";
import {
  CREDENTIAL_PROVIDER_CHECKERS,
  validateProviderCredentials,
} from "../commands/provider-credentials";
import { createProviderAdapter } from "../providers";
import { PricingProviderSchema, type ProviderName, ProviderNameSchema } from "../types";

/**
 * Every `ProviderNameSchema` member must reach every mandatory touch point, or
 * be exempted there with a one-line reason (#1559). A failure names the
 * provider and the file to edit.
 *
 * Some lists are subsets or supersets by design (PricingProviderSchema also
 * accepts `gemini`; the local-harness lists skip cloud providers), so each
 * touch point only asserts that every provider is present or consciously
 * exempted. An exemption for a provider that is actually present fails as
 * stale, so the map cannot rot.
 *
 * Touch points that are already compile-bound to one of these lists are not
 * repeated here: HARNESS_LABEL and ICON_BY_HARNESS (`Record<ProviderName, …>`
 * over the UI's PROVIDER_NAMES), ROUTING_PREFIXES_BY_PROVIDER
 * (`Record<PricingProvider, …>`), the session-costs `provider` field (reuses
 * PricingProviderSchema), DEFAULT_MODEL_TIER_MAP and PROVIDER_STEER_CAPABILITIES
 * (`Record<ProviderName, …>`; the factory switch is covered by
 * provider-steering-capabilities.test.ts).
 */

const repoRoot = join(import.meta.dir, "..", "..");

async function readRepoFile(relPath: string): Promise<string> {
  return Bun.file(join(repoRoot, relPath)).text();
}

/** The quoted members of the first array/enum literal matched by `pattern`. */
async function literalMembers(relPath: string, pattern: RegExp): Promise<string[]> {
  const match = (await readRepoFile(relPath)).match(pattern);
  if (!match?.[1]) {
    throw new Error(`Could not find ${pattern} in ${relPath}. Did the declaration move?`);
  }
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
}

/** The provider names listed after `Supported:` in an unknown-provider error. */
function supportedList(message: string): string[] {
  const list = message.split("Supported:")[1];
  if (list === undefined) throw new Error(`No "Supported:" list in: ${message}`);
  return list
    .replace(/\.\s*$/, "")
    .split(",")
    .map((name) => name.trim());
}

const modelsDevFixture = {
  anthropic: { models: { "claude-test": { cost: { input: 1, output: 2 } } } },
  openai: { models: { "gpt-test": { cost: { input: 1, output: 2 } } } },
  openrouter: { models: { "test/model": { cost: { input: 1, output: 2 } } } },
  xai: { models: { "grok-test": { cost: { input: 1, output: 2 } } } },
};

interface TouchPoint {
  /** The file a new provider must be added to. */
  file: string;
  /** What inside that file. */
  what: string;
  members: () => Promise<readonly string[]>;
  /** Providers deliberately absent here, each with a one-line reason. */
  exempt: Partial<Record<ProviderName, string>>;
}

const TOUCH_POINTS: TouchPoint[] = [
  {
    file: "src/commands/provider-credentials.ts",
    what: "CREDENTIAL_PROVIDER_CHECKERS (and the SupportedProvider union it is keyed by)",
    members: async () => Object.keys(CREDENTIAL_PROVIDER_CHECKERS),
    exempt: {},
  },
  {
    file: "src/commands/provider-credentials.ts",
    what: "the validateProviderCredentials switch (dashboard Test connection)",
    members: async () => {
      const source = await readRepoFile("src/commands/provider-credentials.ts");
      const start = source.indexOf("export async function validateProviderCredentials(");
      const end = source.indexOf("\n}\n", start);
      if (start === -1 || end === -1) {
        throw new Error(
          "Could not find validateProviderCredentials in src/commands/provider-credentials.ts.",
        );
      }
      return [...source.slice(start, end).matchAll(/case "([^"]+)":/g)].map((m) => m[1] as string);
    },
    exempt: {},
  },
  {
    file: "src/commands/provider-credentials.ts",
    what: "the validateProviderCredentials unknown-provider error message",
    members: async () => {
      const result = await validateProviderCredentials("__unregistered_provider__");
      return supportedList(result.ok ? "" : result.error);
    },
    exempt: {},
  },
  {
    file: "src/providers/index.ts",
    what: "the createProviderAdapter unknown-provider error message",
    members: async () => {
      try {
        await createProviderAdapter("__unregistered_provider__");
      } catch (error) {
        return supportedList(String(error));
      }
      throw new Error("createProviderAdapter accepted an unregistered provider.");
    },
    exempt: {},
  },
  {
    file: "src/types.ts",
    what: "PricingProviderSchema (#1636; the session-costs provider field reuses it)",
    members: async () => PricingProviderSchema.options,
    exempt: {},
  },
  {
    file: "src/be/seed-pricing.ts",
    what: "the provider rows buildPricingSeedRows emits",
    members: async () => [
      ...new Set(buildPricingSeedRows(modelsDevFixture).map((row) => row.provider)),
    ],
    exempt: {
      acp: "A generic ACP target owns its own billing and the adapter reports totalCostUsd: 0.",
      vibe: "Vibe bills the Mistral plan's Vibe allowance and reports no USD cost; token rates are not measured yet.",
    },
  },
  {
    file: "apps/ui/src/api/types.ts",
    what: "PROVIDER_NAMES (#1637; HARNESS_LABEL and ICON_BY_HARNESS are typed against it)",
    members: () =>
      literalMembers("apps/ui/src/api/types.ts", /export const PROVIDER_NAMES = \[([^\]]*)\]/),
    exempt: {},
  },
  {
    file: "src/http/agents.ts",
    what: "LocalHarnessProviderSchema (PATCH /api/agents/{id}/runtime)",
    members: () =>
      literalMembers(
        "src/http/agents.ts",
        /const LocalHarnessProviderSchema = z\.enum\(\[([^\]]*)\]/,
      ),
    exempt: {
      "claude-managed":
        "Cloud harness: runs in Anthropic's sandbox, no local runtime to configure.",
      devin: "Cloud harness: runs on Devin's API, no local runtime to configure.",
    },
  },
  {
    file: "apps/ui/src/lib/agent-runtime-models.ts",
    what: "LOCAL_HARNESSES (dashboard runtime harness picker)",
    members: () =>
      literalMembers(
        "apps/ui/src/lib/agent-runtime-models.ts",
        /export const LOCAL_HARNESSES[^=]*=\s*\[([^\]]*)\]/,
      ),
    exempt: {
      "claude-managed":
        "Cloud harness: runs in Anthropic's sandbox, no local runtime to configure.",
      devin: "Cloud harness: runs on Devin's API, no local runtime to configure.",
    },
  },
];

describe("provider registration synchronization", () => {
  for (const touchPoint of TOUCH_POINTS) {
    describe(`${touchPoint.file}: ${touchPoint.what}`, () => {
      test("the extractor finds the list and every exemption is still needed", async () => {
        const members = await touchPoint.members();
        expect(members.length).toBeGreaterThan(0);
        const stale = Object.keys(touchPoint.exempt).filter((provider) =>
          members.includes(provider),
        );
        if (stale.length > 0) {
          throw new Error(
            `Stale exemption in ${touchPoint.file} (${touchPoint.what}): ${stale.join(", ")} is now present. Remove it from the exempt map in src/tests/provider-registration.test.ts.`,
          );
        }
      });

      for (const provider of ProviderNameSchema.options) {
        if (touchPoint.exempt[provider]) continue;
        test(`registers ${provider}`, async () => {
          const members = await touchPoint.members();
          if (!members.includes(provider)) {
            throw new Error(
              `Provider "${provider}" is missing from ${touchPoint.what} in ${touchPoint.file}. Add it there, or exempt it for this touch point in src/tests/provider-registration.test.ts with a one-line reason.`,
            );
          }
        });
      }
    });
  }
});

// ─── docker-entrypoint.sh ────────────────────────────────────────────────────
// Bash chains a TS type cannot reach, so these run the real blocks in a bash
// subprocess and check which branch each provider lands in.

const entrypoint = await readRepoFile("docker-entrypoint.sh");

const bootstrapStart = 'if [ "$HARNESS_PROVIDER" = "pi" ]; then';
const bootstrapEnd = "# ---- Git safe.directory backstop ----";
const bootstrapBlock = entrypoint.slice(
  entrypoint.indexOf(bootstrapStart),
  entrypoint.indexOf(bootstrapEnd),
);
const codexHomeAssignment = 'WORKER_CODEX_HOME="/home/worker/.codex"';
const agyDirAssignment = 'WORKER_AGY_DIR="/home/worker/.gemini/antigravity-cli"';
const isolatedBootstrapBlock = bootstrapBlock
  .replace(codexHomeAssignment, 'WORKER_CODEX_HOME="$TEST_WORKER_CODEX_HOME"')
  .replace(agyDirAssignment, 'WORKER_AGY_DIR="$TEST_WORKER_AGY_DIR"');
if (isolatedBootstrapBlock === bootstrapBlock) {
  throw new Error(`Could not isolate entrypoint assignment: ${codexHomeAssignment}`);
}
