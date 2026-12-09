import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { closeDb, getPromptTemplates, initDb, upsertPromptTemplate } from "../be/db";
import { seedDefaultTemplates } from "../be/seed-prompt-templates";
import { handlePromptTemplates } from "../http/prompt-templates";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { getPromptTemplateDefaultDrift } from "../prompts/default-drift";
import { clearTemplateDefinitions, registerTemplate } from "../prompts/registry";
import { resolveTemplate } from "../prompts/resolver";
import { restoreAllTemplateDefinitions } from "./template-registry-helpers";

const TEST_DB_PATH = "./test-prompt-resolver.sqlite";

async function dispatchPromptTemplates(path: string): Promise<unknown> {
  const req = Readable.from([]) as IncomingMessage;
  req.method = "GET";
  req.url = path;

  let body = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
    writeHead() {
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) body += String(chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  const handled = await handlePromptTemplates(
    req,
    res,
    getPathSegments(path),
    parseQueryParams(path),
  );
  expect(handled).toBe(true);
  return JSON.parse(body);
}

describe("Prompt Template Resolver", () => {
  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {
        // File doesn't exist
      }
    }
    // Clear any previously registered templates before init
    clearTemplateDefinitions();
    closeDb();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {
        // File doesn't exist
      }
    }
    // This file clears the process-wide registry; heal it so later test files
    // (whose import graphs already evaluated the template modules) don't
    // resolve empty templates. CI(Linux)-only breakage otherwise — see
    // template-registry-helpers.ts.
    await restoreAllTemplateDefinitions();
  });

  // ============================================================================
  // Resolver — basic resolution
  // ============================================================================

  describe("resolver basics", () => {
    beforeEach(() => {
      clearTemplateDefinitions();
    });

    test("basic resolution: eventType + variables → interpolated string", async () => {
      registerTemplate({
        eventType: "resolve.basic",
        header: "Event: {{event}}",
        defaultBody: "Hello {{user}}, event is {{event}}",
        variables: [
          { name: "event", description: "Event name" },
          { name: "user", description: "Username" },
        ],
        category: "event",
      });

      const result = await resolveTemplate("resolve.basic", { event: "push", user: "alice" });
      expect(result.skipped).toBe(false);
      expect(result.text).toBe("Event: push\n\nHello alice, event is push");
      expect(result.unresolved.length).toBe(0);
    });
  });

  // ============================================================================
  // Resolver — DB overrides and scope
  // ============================================================================

  describe("resolver DB overrides", () => {
    beforeEach(() => {
      clearTemplateDefinitions();
    });

    test("DB body override replaces code defaultBody", async () => {
      registerTemplate({
        eventType: "resolve.db_override",
        header: "H",
        defaultBody: "Default body",
        variables: [],
        category: "event",
      });

      // Insert a DB override
      await upsertPromptTemplate({
        eventType: "resolve.db_override",
        scope: "global",
        body: "Custom DB body",
      });

      const result = await resolveTemplate("resolve.db_override", {});
      expect(result.text).toBe("H\n\nCustom DB body");
      expect(result.templateId).toBeDefined();
      expect(result.scope).toBe("global");
    });

    test("scope override: agent-level body replaces global default", async () => {
      const agentId = "resolver-agent-001";

      registerTemplate({
        eventType: "resolve.scope_override",
        header: "",
        defaultBody: "Default",
        variables: [],
        category: "event",
      });

      await upsertPromptTemplate({
        eventType: "resolve.scope_override",
        scope: "global",
        body: "Global body",
      });
      await upsertPromptTemplate({
        eventType: "resolve.scope_override",
        scope: "agent",
        scopeId: agentId,
        body: "Agent body",
      });

      const result = await resolveTemplate("resolve.scope_override", {}, { agentId });
      expect(result.text).toBe("Agent body");
      expect(result.scope).toBe("agent");
    });

    test("skip_event returns { skipped: true }", async () => {
      registerTemplate({
        eventType: "resolve.skip",
        header: "H",
        defaultBody: "Body",
        variables: [],
        category: "event",
      });

      await upsertPromptTemplate({
        eventType: "resolve.skip",
        scope: "global",
        state: "skip_event",
        body: "Skipped body",
      });

      const result = await resolveTemplate("resolve.skip", {});
      expect(result.skipped).toBe(true);
      expect(result.text).toBe("");
    });

    test("default_prompt_fallback falls through to next scope", async () => {
      const agentId = "resolver-fallback-agent";

      registerTemplate({
        eventType: "resolve.fallback",
        header: "",
        defaultBody: "Code default",
        variables: [],
        category: "event",
      });

      await upsertPromptTemplate({
        eventType: "resolve.fallback",
        scope: "agent",
        scopeId: agentId,
        state: "default_prompt_fallback",
        body: "Agent fallback",
      });
      await upsertPromptTemplate({
        eventType: "resolve.fallback",
        scope: "global",
        state: "enabled",
        body: "Global enabled",
      });

      const result = await resolveTemplate("resolve.fallback", {}, { agentId });
      expect(result.text).toBe("Global enabled");
      expect(result.scope).toBe("global");
    });

    test("wildcard resolution in resolver context", async () => {
      registerTemplate({
        eventType: "resolve.wild.specific",
        header: "",
        defaultBody: "Specific default",
        variables: [],
        category: "event",
      });

      // Only a wildcard DB entry exists
      await upsertPromptTemplate({
        eventType: "resolve.wild.*",
        scope: "global",
        body: "Wildcard body",
      });

      const result = await resolveTemplate("resolve.wild.specific", {});
      expect(result.text).toBe("Wildcard body");
    });
  });

  // ============================================================================
  // Resolver — {{@template[id]}} expansion
  // ============================================================================

  describe("template reference expansion", () => {
    beforeEach(() => {
      clearTemplateDefinitions();
    });

    test("basic {{@template[id]}} expansion", async () => {
      registerTemplate({
        eventType: "ref.main",
        header: "",
        defaultBody: "Main body. Included: {{@template[ref.common]}}",
        variables: [],
        category: "event",
      });
      registerTemplate({
        eventType: "ref.common",
        header: "",
        defaultBody: "Common snippet",
        variables: [],
        category: "common",
      });

      const result = await resolveTemplate("ref.main", {});
      expect(result.text).toBe("Main body. Included: Common snippet");
    });

    test("depth limit exceeded (>3 levels) — token left as-is", async () => {
      registerTemplate({
        eventType: "deep.0",
        header: "",
        defaultBody: "D0[{{@template[deep.1]}}]",
        variables: [],
        category: "event",
      });
      registerTemplate({
        eventType: "deep.1",
        header: "",
        defaultBody: "D1[{{@template[deep.2]}}]",
        variables: [],
        category: "common",
      });
      registerTemplate({
        eventType: "deep.2",
        header: "",
        defaultBody: "D2[{{@template[deep.3]}}]",
        variables: [],
        category: "common",
      });
      registerTemplate({
        eventType: "deep.3",
        header: "",
        defaultBody: "D3[{{@template[deep.4]}}]",
        variables: [],
        category: "common",
      });
      registerTemplate({
        eventType: "deep.4",
        header: "",
        defaultBody: "D4-leaf",
        variables: [],
        category: "common",
      });

      const result = await resolveTemplate("deep.0", {});
      // depth.0 body starts at depth 0, expands depth.1 at depth 1, depth.2 at depth 2,
      // depth.3 at depth 3 — at this point the body of depth.3 contains {{@template[deep.4]}}
      // which would require depth 4, exceeding MAX_TEMPLATE_REF_DEPTH of 3.
      // The leftover token is then treated as a variable by interpolate() and replaced with ""
      // but tracked in unresolved.
      expect(result.text).toBe("D0[D1[D2[D3[]]]]");
      expect(result.unresolved).toContain("@template[deep.4]");
    });

    test("cycle detection — token left as-is", async () => {
      registerTemplate({
        eventType: "cycle.a",
        header: "",
        defaultBody: "A[{{@template[cycle.b]}}]",
        variables: [],
        category: "event",
      });
      registerTemplate({
        eventType: "cycle.b",
        header: "",
        defaultBody: "B[{{@template[cycle.a]}}]",
        variables: [],
        category: "common",
      });

      const result = await resolveTemplate("cycle.a", {});
      // cycle.a → expand cycle.b (add cycle.b to visited) → cycle.b body has cycle.a ref
      // → cycle.a is NOT in visited yet, so it expands cycle.a again (add cycle.a to visited)
      // → cycle.a body has cycle.b ref → cycle.b IS in visited → cycle detected, left as-is.
      // The leftover token is treated as a variable by interpolate() and replaced with ""
      // but tracked in unresolved.
      expect(result.text).toBe("A[B[A[]]]");
      expect(result.unresolved).toContain("@template[cycle.b]");
    });

    test("template ref with DB override for referenced template", async () => {
      registerTemplate({
        eventType: "refdb.main",
        header: "",
        defaultBody: "Main: {{@template[refdb.sub]}}",
        variables: [],
        category: "event",
      });
      registerTemplate({
        eventType: "refdb.sub",
        header: "",
        defaultBody: "Default sub",
        variables: [],
        category: "common",
      });

      // Override the sub template in DB
      await upsertPromptTemplate({
        eventType: "refdb.sub",
        scope: "global",
        body: "DB override sub",
      });

      const result = await resolveTemplate("refdb.main", {});
      expect(result.text).toBe("Main: DB override sub");
    });
  });

  // ============================================================================
  // Seeding
  // ============================================================================

  describe("seeding", () => {
    beforeEach(() => {
      clearTemplateDefinitions();
    });

    test("re-seeding updates defaults when code body changes", async () => {
      registerTemplate({
        eventType: "seed.test.reseed",
        header: "",
        defaultBody: "Original default",
        variables: [],
        category: "event",
      });

      seedDefaultTemplates();

      const before = await getPromptTemplates({
        eventType: "seed.test.reseed",
        scope: "global",
        isDefault: true,
      });
      expect(before.length).toBe(1);
      expect(before[0].body).toBe("Original default");

      // Simulate code change by re-registering with different body
      clearTemplateDefinitions();
      registerTemplate({
        eventType: "seed.test.reseed",
        header: "",
        defaultBody: "Updated default",
        variables: [],
        category: "event",
      });

      seedDefaultTemplates();

      const after = await getPromptTemplates({
        eventType: "seed.test.reseed",
        scope: "global",
        isDefault: true,
      });
      expect(after.length).toBe(1);
      expect(after[0].body).toBe("Updated default");
    });

    test("re-seeding does not touch user customizations (isDefault=false)", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      registerTemplate({
        eventType: "seed.test.custom",
        header: "",
        defaultBody: "Default body v1",
        variables: [],
        category: "event",
      });

      seedDefaultTemplates();

      // User customizes the template (upsert at global scope flips isDefault to false)
      await upsertPromptTemplate({
        eventType: "seed.test.custom",
        scope: "global",
        body: "Default body v1",
        changedBy: "user-123",
      });

      // Verify it's no longer default
      const customized = await getPromptTemplates({
        eventType: "seed.test.custom",
        scope: "global",
      });
      expect(customized.length).toBe(1);
      expect(customized[0].isDefault).toBe(false);
      expect(customized[0].body).toBe("Default body v1");

      // Re-seed with updated code
      clearTemplateDefinitions();
      registerTemplate({
        eventType: "seed.test.custom",
        header: "",
        defaultBody: "Default body version 2",
        variables: [],
        category: "event",
      });

      seedDefaultTemplates();

      // User customization should be untouched (isDefault=false won't match the filter)
      const afterReseed = await getPromptTemplates({
        eventType: "seed.test.custom",
        scope: "global",
      });
      expect(afterReseed.length).toBe(1);
      expect(afterReseed[0].body).toBe("Default body v1");
      expect(afterReseed[0].isDefault).toBe(false);
      expect(
        getPromptTemplateDefaultDrift(afterReseed[0], "Default body version 2").defaultDrifted,
      ).toBe(true);
      const response = (await dispatchPromptTemplates(
        "/api/prompt-templates?eventType=seed.test.custom",
      )) as { templates: Array<{ defaultDrifted: boolean }> };
      expect(response.templates).toHaveLength(1);
      expect(response.templates[0]?.defaultDrifted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('"seed.test.custom"');
      expect(warn.mock.calls[0]?.[0]).toContain("frozen for 0 hours");
      expect(warn.mock.calls[0]?.[0]).toContain(
        "byte delta +7 (code default 22 bytes, customization 15 bytes)",
      );
      warn.mockRestore();
    });

    test("customized templates matching the code default preserve skip_event state", async () => {
      registerTemplate({
        eventType: "seed.test.custom-matching-skipped",
        header: "",
        defaultBody: "Still current",
        variables: [],
        category: "event",
      });

      seedDefaultTemplates();
      const skipped = await upsertPromptTemplate({
        eventType: "seed.test.custom-matching-skipped",
        scope: "global",
        state: "skip_event",
        body: "Still current",
        changedBy: "user-123",
      });
      expect(skipped.isDefault).toBe(false);
      expect(skipped.state).toBe("skip_event");

      seedDefaultTemplates();

      const afterReseed = await getPromptTemplates({
        eventType: "seed.test.custom-matching-skipped",
        scope: "global",
      });
      expect(afterReseed).toHaveLength(1);
      expect(afterReseed[0].body).toBe("Still current");
      expect(afterReseed[0].state).toBe("skip_event");
      expect(afterReseed[0].isDefault).toBe(false);
      expect(afterReseed[0].version).toBe(skipped.version);
    });
  });
});
