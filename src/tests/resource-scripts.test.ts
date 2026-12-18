/**
 * The script and script API pre-checks and operations (src/be/resources/scripts.ts).
 *
 * The authorization table runs each pre-check for each principal kind on
 * SQLite. Scripts do not read RESTRICT_WORKER_WRITES, so the table runs once.
 * The operations suite proves that each operation enforces its gate in its
 * transaction. The transactional cases (write, rollback, race to 404, the app
 * reference block, one audit row per decision, one embed after the commit, one
 * secret registration at the commit before the operation returns, the endpoint
 * id retry) run on SQLite, and on
 * Postgres under STORAGE_TX_REPLAY when
 * STORAGE_TEST_POSTGRES_URL is set (see `postgres()` in resource-test-helpers.ts).
 * Replay runs each transaction callback twice, so an audit, an embed or a
 * secret registration inside the transaction would show up twice.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createApp, deleteApp } from "../apps/store";
import { __resetEncryptionKeyForTests } from "../be/crypto";
import { ResourceForbiddenError, ResourceNotFoundError } from "../be/resources/errors";
import {
  assertCanManageScriptApi,
  assertCanWriteScript,
  createScriptApiFor,
  deleteScriptApiFor,
  deleteScriptFor,
  rotateScriptApiSecretFor,
  updateScriptApiFor,
  upsertScriptFor,
} from "../be/resources/scripts";
import {
  createScriptApi,
  deleteScript,
  deleteScriptApi,
  getScript,
  getScriptApiById,
  insertScript,
  listScriptApisForScript,
  listScriptVersions,
  type ScriptWriteArgs,
} from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import * as secretRegistry from "../be/secret-registry";
import { clearAuditSink, type PermissionVerb, type RbacPrincipal } from "../rbac";
import * as shortId from "../utils/short-id";
import {
  type Agents,
  ALL_OK,
  audited,
  createAgents,
  type Expected,
  outcome,
  postgres,
  principalsFor,
  recordAudits,
  saveEnv,
  sqlite,
  WHO,
  type Who,
} from "./resource-test-helpers";

/** `script.global.*` is lead-only for every principal kind. */
const leadOnly = (verb: PermissionVerb): Expected => ({
  lead: "ok",
  owner: verb,
  other: verb,
  userGranted: verb,
  userNoGrant: verb,
  operator: verb,
  guest: verb,
});

/** Only an agent-bound token is checked: a non-lead agent gets `verb`, the rest pass. */
const nonLeadAgentsRefused = (verb: PermissionVerb): Expected => ({
  ...ALL_OK,
  owner: verb,
  other: verb,
});

const scriptData = (
  scope: "global" | "agent",
  agentId: string,
  overrides: Partial<ScriptWriteArgs> = {},
): ScriptWriteArgs => ({
  name: `${scope}-${crypto.randomUUID()}`,
  scope,
  scopeId: scope === "agent" ? agentId : null,
  source: "export default async () => ({ ok: true });",
  description: "resource test",
  intent: "resource test",
  signatureJson: JSON.stringify({ argsType: "unknown", resultType: "unknown", description: "" }),
  agentId,
  isScratch: false,
  typeChecked: true,
  ...overrides,
});

const identityOf = (data: ScriptWriteArgs) => ({
  name: data.name,
  scope: data.scope,
  scopeId: data.scopeId,
});

function setUpScriptEnv(embedded: string[]) {
  const restore = saveEnv("SECRETS_ENCRYPTION_KEY");
  process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");
  __resetEncryptionKeyForTests();
  setScriptEmbeddingProviderForTests({
    name: "test/resource-scripts",
    dimensions: 2,
    async embed(text: string) {
      embedded.push(text);
      return new Float32Array([1, 0]);
    },
    async embedBatch(texts: string[]) {
      embedded.push(...texts);
      return texts.map(() => new Float32Array([1, 0]));
    },
  });
  return () => {
    setScriptEmbeddingProviderForTests(null);
    restore();
    __resetEncryptionKeyForTests();
  };
}

describe("script write authorization", () => {
  const engine = sqlite();
  let principals: Record<Who, RbacPrincipal>;

  beforeAll(async () => {
    await engine.open();
    principals = principalsFor(await createAgents());
    recordAudits();
  });

  afterAll(async () => {
    clearAuditSink();
    await engine.close();
  });

  const CASES: { name: string; expected: Expected; run: (p: RbacPrincipal) => void }[] = [
    {
      name: "global script",
      expected: leadOnly("script.global.write"),
      run: (p) => assertCanWriteScript(p, "script.global.write", "global"),
    },
    {
      name: "agent script",
      expected: ALL_OK,
      run: (p) => assertCanWriteScript(p, "script.global.write", "agent"),
    },
    {
      name: "script API",
      expected: nonLeadAgentsRefused("script.api.create"),
      run: (p) => assertCanManageScriptApi(p, "script.api.create"),
    },
  ];

  for (const { name, expected, run } of CASES) {
    for (const who of WHO) {
      test(`${name}: ${who} -> ${expected[who]}`, async () => {
        expect(await outcome(() => run(principals[who]))).toBe(expected[who]);
      });
    }
  }

  // The pre-check opens no transaction, so this runs on one engine.
  test("a pre-check refusal audits the deny once and an allow audits nothing", async () => {
    for (const [verb, run] of [
      [
        "script.global.write",
        () => assertCanWriteScript(principals.owner, "script.global.write", "global"),
      ],
      ["script.api.rotate", () => assertCanManageScriptApi(principals.owner, "script.api.rotate")],
    ] as const) {
      const deny = await audited(run);
      expect(deny.error).toBeInstanceOf(ResourceForbiddenError);
      expect(deny.rows).toEqual([{ verb, allow: false }]);
    }
    const allow = await audited(() =>
      assertCanWriteScript(principals.lead, "script.global.delete", "global"),
    );
    expect(allow.rows).toEqual([]);
  });
});

for (const engine of [sqlite(), postgres()]) {
  describe.skipIf(engine.skip)(`script operations on ${engine.name}`, () => {
    const embedded: string[] = [];
    let restoreEnv: () => void;
    let agents: Agents;
    let principals: Record<Who, RbacPrincipal>;

    const endpointOf = async (scriptId: string, authMode: "bearer" | "none" = "bearer") =>
      createScriptApi({ scriptId, agentId: agents.owner, authMode });

    beforeAll(async () => {
      restoreEnv = setUpScriptEnv(embedded);
      await engine.open();
      agents = await createAgents();
      principals = principalsFor(agents);
      recordAudits();
    }, 60_000);

    afterAll(async () => {
      clearAuditSink();
      await engine.close();
      restoreEnv();
    });

    test("upsert writes the row and its version, embeds once after the commit and audits the allow once", async () => {
      const data = scriptData("global", agents.lead);
      embedded.length = 0;
      const created = await audited(() => upsertScriptFor(principals.lead, data));
      expect(created.result).toMatchObject({ isNew: true, contentDeduped: false });
      expect(embedded).toHaveLength(1);
      expect(created.rows).toEqual([{ verb: "script.global.write", allow: true }]);

      const source = "export default async () => ({ ok: 2 });";
      embedded.length = 0;
      const updated = await audited(() => upsertScriptFor(principals.lead, { ...data, source }));
      expect(updated.result?.script.version).toBe(2);
      expect(await listScriptVersions(updated.result!.script.id)).toHaveLength(2);
      expect(embedded).toHaveLength(1);
      expect(updated.rows).toEqual([{ verb: "script.global.write", allow: true }]);
    });

    test("an agent-scope scratch upsert writes with no audit row and no embed", async () => {
      const data = scriptData("agent", agents.owner, {
        name: `scratch-${crypto.randomUUID()}`,
        isScratch: true,
      });
      embedded.length = 0;
      const { result, rows } = await audited(() => upsertScriptFor(principals.owner, data));
      expect(result?.script.isScratch).toBe(true);
      expect(await getScript(identityOf(data))).not.toBeNull();
      expect(embedded).toEqual([]);
      expect(rows).toEqual([]);
    });

    test("delete is blocked by an app reference in its transaction, then deletes, and audits each allow once", async () => {
      const data = scriptData("global", agents.lead);
      const { script } = await upsertScriptFor(principals.lead, data);
      const app = await createApp({
        name: `ref-app-${crypto.randomUUID()}`,
        definition: {
          models: {},
          actions: { run: { kind: "script", scriptId: script.id } },
          pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
          defaultPage: "main",
        } as never,
      });
      const blocked = await audited(() => deleteScriptFor(principals.lead, identityOf(data)));
      await deleteApp(app.id);
      expect(blocked.result).toMatchObject({ blocked: [{ path: `apps.${app.id}` }] });
      expect(await getScript(identityOf(data))).not.toBeNull();
      expect(blocked.rows).toEqual([{ verb: "script.global.delete", allow: true }]);

      const deleted = await audited(() => deleteScriptFor(principals.lead, identityOf(data)));
      expect(deleted.result).toEqual({ deleted: true });
      expect(await getScript(identityOf(data))).toBeNull();
      expect(deleted.rows).toEqual([{ verb: "script.global.delete", allow: true }]);
    });

    test("script API create, update, rotate and delete write, audit each allow once and register each token once", async () => {
      const script = await insertScript(scriptData("agent", agents.owner));
      const registered = spyOn(secretRegistry, "registerStoredSecret");
      // Restored in `finally`: a failed assertion must not leave the spy on the next engine.
      try {
        const tokens = () => registered.mock.calls.map(([token]) => token);
        // The tokens registered when the operation resolved, read before `audited` sleeps: the
        // caller sends the token in its response, so the scrubber must know it by then.
        let onReturn: unknown[] = [];
        const created = await audited(async () => {
          const api = await createScriptApiFor(principals.lead, {
            scriptId: script.id,
            agentId: agents.owner,
            authMode: "bearer",
            label: "v1",
          });
          onReturn = tokens();
          return api;
        });
        const id = created.result!.id;
        expect(created.result?.token).toMatch(/^xsk_/);
        // Only the token of the committed attempt: a replayed attempt's token is never stored.
        expect(onReturn).toEqual([created.result!.token]);
        expect(created.rows).toEqual([{ verb: "script.api.create", allow: true }]);

        const updated = await audited(() =>
          updateScriptApiFor(principals.lead, script.id, id, { enabled: false, label: "v2" }),
        );
        expect(updated.result).toMatchObject({ enabled: false, label: "v2" });
        expect(updated.rows).toEqual([{ verb: "script.api.update", allow: true }]);

        const rotated = await audited(async () => {
          const api = await rotateScriptApiSecretFor(principals.lead, script.id, id, null);
          onReturn = tokens();
          return api;
        });
        expect(rotated.result?.token).toMatch(/^xsk_/);
        expect(rotated.result?.token).not.toBe(created.result?.token);
        expect(rotated.rows).toEqual([{ verb: "script.api.rotate", allow: true }]);
        const committed = [created.result!.token, rotated.result!.token];
        expect(onReturn).toEqual(committed);
        // No late registration either.
        expect(tokens()).toEqual(committed);

        // A `none` endpoint has no token: null, which the route answers with 400.
        const none = await endpointOf(script.id, "none");
        const noToken = await audited(() =>
          rotateScriptApiSecretFor(principals.lead, script.id, none.id, null),
        );
        expect(noToken.result).toBeNull();
        expect(noToken.rows).toEqual(rotated.rows);

        const deleted = await audited(() => deleteScriptApiFor(principals.lead, script.id, id));
        expect(deleted.result).toBe(true);
        expect(await getScriptApiById(id)).toBeNull();
        expect(deleted.rows).toEqual([{ verb: "script.api.delete", allow: true }]);
      } finally {
        registered.mockRestore();
      }
    });

    test("a refusal in the transaction writes nothing and audits the deny once", async () => {
      const global = scriptData("global", agents.lead);
      const kept = await insertScript(global);
      const endpoint = await endpointOf(kept.id);
      const before = await getScriptApiById(endpoint.id);
      const owner = principals.owner;
      embedded.length = 0;
      const refusals: [PermissionVerb, () => Promise<unknown>][] = [
        ["script.global.write", () => upsertScriptFor(owner, scriptData("global", agents.owner))],
        ["script.global.delete", () => deleteScriptFor(owner, identityOf(global))],
        [
          "script.api.create",
          () =>
            createScriptApiFor(owner, {
              scriptId: kept.id,
              agentId: agents.owner,
              authMode: "none",
            }),
        ],
        [
          "script.api.update",
          () => updateScriptApiFor(owner, kept.id, endpoint.id, { enabled: false }),
        ],
        ["script.api.rotate", () => rotateScriptApiSecretFor(owner, kept.id, endpoint.id, null)],
        ["script.api.delete", () => deleteScriptApiFor(owner, kept.id, endpoint.id)],
      ];
      for (const [verb, run] of refusals) {
        const { error, rows } = await audited(run);
        expect((error as ResourceForbiddenError).verb).toBe(verb);
        expect(rows).toEqual([{ verb, allow: false }]);
      }
      expect(await getScript(identityOf(global))).not.toBeNull();
      expect(await listScriptApisForScript(kept.id)).toHaveLength(1);
      expect(await getScriptApiById(endpoint.id)).toEqual(before);
      expect(embedded).toEqual([]);
    });

    test("a failed write rolls back and audits nothing", async () => {
      const data = scriptData("global", agents.lead, { fsMode: "bogus" as never });
      embedded.length = 0;
      const { error, rows } = await audited(() => upsertScriptFor(principals.lead, data));
      expect(error).toBeInstanceOf(Error);
      expect(await getScript(identityOf(data))).toBeNull();
      expect(embedded).toEqual([]);
      expect(rows).toEqual([]);
    });

    test("a row deleted after the pre-check is not found and audits nothing", async () => {
      const script = await insertScript(scriptData("agent", agents.owner));
      const other = await insertScript(scriptData("agent", agents.owner));
      const gone = await endpointOf(script.id);
      const live = await endpointOf(script.id);
      assertCanManageScriptApi(principals.lead, "script.api.update");
      await deleteScriptApi(gone.id);
      const lead = principals.lead;
      for (const run of [
        () => updateScriptApiFor(lead, script.id, gone.id, { enabled: false }),
        () => rotateScriptApiSecretFor(lead, script.id, gone.id, null),
        () => deleteScriptApiFor(lead, script.id, gone.id),
        // An endpoint of another script is not found either.
        () => deleteScriptApiFor(lead, other.id, live.id),
      ]) {
        const { error, rows } = await audited(run);
        expect(error).toEqual(new ResourceNotFoundError("Endpoint not found"));
        expect(rows).toEqual([]);
      }

      await deleteScript({ name: script.name, scope: "agent", scopeId: agents.owner });
      const create = await audited(() =>
        createScriptApiFor(lead, { scriptId: script.id, agentId: agents.owner, authMode: "none" }),
      );
      expect(create.error).toEqual(new ResourceNotFoundError("Script not found"));
      expect(create.rows).toEqual([]);
    });

    test("an endpoint id collision retries inside the operation transaction", async () => {
      const script = await insertScript(scriptData("agent", agents.owner));
      const taken = await endpointOf(script.id);
      const fresh = `fresh${crypto.randomUUID().slice(0, 7)}`;
      let calls = 0;
      // Every transaction attempt asks for ids again: the first id of each collides.
      const ids = spyOn(shortId, "generateShortId").mockImplementation(() =>
        calls++ % 2 === 0 ? taken.id : fresh,
      );
      try {
        const { result, error } = await audited(() =>
          createScriptApiFor(principals.lead, {
            scriptId: script.id,
            agentId: agents.owner,
            authMode: "none",
          }),
        );
        expect(error).toBeUndefined();
        expect(result?.id).toBe(fresh);
      } finally {
        ids.mockRestore();
      }
      expect((await listScriptApisForScript(script.id)).map((api) => api.id).sort()).toEqual(
        [fresh, taken.id].sort(),
      );
    });
  });
}
