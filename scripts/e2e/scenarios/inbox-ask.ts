import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import { MockLlmHttpError } from "../mocks/llm";
import type { Scenario } from "../run";
import {
  asUser,
  callTool,
  cancelQuietly,
  claimTask,
  createAssignedTask,
  createUser,
  registerWorker,
  retireAgent,
  withMcp,
} from "./core-helpers";
import { codeHosts, pr, SECRET } from "./inbox-helpers";
import { cleanupStack, putConfig, reloadConfig } from "./platform-helpers";

type Row = Record<string, unknown>;

const DAY = 86_400_000;
const NOTHING = { needs: false, ask: "" };
const NEEDS_NOTHING = { needs: false, text: null };
/** The number of a pull request that no other scenario uses. */
const PR = 41_900;

/**
 * A small model reads each finished result of a person's session once, and `GET /api/inbox` says
 * what the result needs from the person. Without an answer of the model the field is not there.
 */
export const inboxAsk: Scenario = {
  name: "inbox-ask",
  order: 718,
  async run(ctx) {
    const cleanup = cleanupStack(ctx);
    cleanup.add("restore the API", () => ctx.restartSut());
    await ctx.restartSut({
      env: {
        GITHUB_DISABLE: "false",
        GITHUB_WEBHOOK_SECRET: SECRET,
        VCS_LINK_POLL_MINUTES: "0",
        INTERNAL_LLM_PROVIDER: "openrouter",
        // Only the asks call the model here.
        TASK_AUTO_TITLE_ENABLED: "false",
      },
    });

    /** What the model answers, by the word that the result begins with. */
    const answers = new Map<string, () => unknown>();
    ctx.llm.setChatResponder(async (request) => {
      if (request.tools?.[0]?.function?.name !== "report_ask") return undefined;
      const text = JSON.stringify(request.messages);
      const answer = [...answers].find(([word]) => text.includes(`${word}: `))?.[1];
      return (await answer?.()) as object | undefined;
    });
    const callsWith = (word: string) =>
      ctx.llm.requests.filter(({ body }) => JSON.stringify(body ?? "").includes(word));

    try {
      const ana = await createUser(ctx, "inbox-ask-ana");
      expectStatus(
        await ctx.api("PUT", `/api/users/${ana}/roles`, { body: { roles: ["admin"] } }),
        [200],
        "make Ana an admin",
      );
      // A lead: the result of a worker first gives the lead a task, so its session would still run.
      const agent = await registerWorker(ctx, "inbox-ask", { isLead: true, maxTasks: 2 });
      cleanup.add("retire the agent", () => retireAgent(ctx, agent));

      const setConfig = async (key: string, value: string) => {
        const { id } = await putConfig(ctx, { key, value });
        const undo = async () => {
          expectStatus(await ctx.api("DELETE", `/api/config/${id}`), [200, 404], `delete ${key}`);
          await reloadConfig(ctx);
        };
        cleanup.add(`delete ${key}`, undo);
        await reloadConfig(ctx);
        return undo;
      };
      const start = async (label: string, extra: Row = {}) => {
        const id = await createAssignedTask(ctx, agent, `${label} ${ctx.nonce}`, {
          source: "ui",
          requestedByUserId: ana,
          ...extra,
        });
        cleanup.add(`cancel ${label}`, () => cancelQuietly(ctx, id));
        await claimTask(ctx, agent, id);
        return id;
      };
      const finish = async (id: string, end: Row) =>
        expectStatus(
          await ctx.api("POST", `/api/tasks/${id}/finish`, { agentId: agent, body: end }),
          [200],
          `finish ${id}`,
        );
      /** A finished session. The title has `word` too, so only `word: ` tells the result. */
      const result = async (word: string, text: string, answer: () => unknown, extra?: Row) => {
        answers.set(word, answer);
        const id = await start(`Session ${word}`, extra);
        await finish(id, { status: "completed", output: `${word}: ${text}` });
        return id;
      };
      const itemOf = async (id: string, shelf = "queue") => {
        const response = await ctx.api("GET", `/api/inbox?limit=200&shelf=${shelf}`, {
          headers: asUser(ana),
        });
        expectStatus(response, [200], "read the inbox");
        return asRecords(response.json, "items").find(({ seeds }) =>
          (seeds as string[]).includes(`task:${id}`),
        );
      };
      const expectAsk = async (id: string, ask: Row, why: string) => {
        let item: Row | undefined;
        const found = await pollUntil(async () => {
          item = await itemOf(id);
          return item?.ask !== undefined;
        }, 15_000);
        expect(found && Bun.deepEquals(item?.ask, ask), `${why}: ${JSON.stringify(item)}`);
      };
      const expectNoAsk = async (id: string, lane: string | null, why: string, shelf?: string) => {
        const item = await itemOf(id, shelf);
        expect(item?.lane === lane && !("ask" in item), `${why}: ${JSON.stringify(item)}`);
      };
      const w = (label: string) => `${label}${ctx.nonce}`;
      const MERGE = { needs: true, text: "Merge shop#419?" };
      const mergeAnswer = () => ({ needs: true, ask: MERGE.text });

      // ── The flag of the new inbox is off by default: no call. A saved flag works at once. ──
      const early = await result(w("early"), "Ready for you to merge.", mergeAnswer);
      const flagOff = await setConfig("AS_FF_NEW_INBOX", "true");

      // ── An ask, and nothing. ──
      const ask = await result(
        w("merge"),
        `The first line. ${"a".repeat(1_500)} ${w("middle")} ${"b".repeat(1_500)} The last line.`,
        mergeAnswer,
      );
      await expectAsk(ask, MERGE, "a result that asks for a merge");
      const report = await result(w("report"), "All 12 pages load. Done.", () => NOTHING);
      await expectAsk(report, NEEDS_NOTHING, "a report");
      const [call] = callsWith(w("merge"));
      const sent = JSON.stringify(call?.body);
      expect(
        sent.includes("The first line.") &&
          sent.includes("The last line.") &&
          sent.includes(`Session ${w("merge")}`) &&
          !sent.includes(w("middle")),
        `the model gets the title, the start and the end: ${sent}`,
      );
      expect(callsWith(w("merge")).length === 1, "one answer needs one call");
      expect(callsWith(w("early")).length === 0, "the model read a result while the flag was off");
      await expectNoAsk(early, "review", "a result from before the flag");

      const single = await ctx.api("GET", `/api/inbox/items/task/${ask}`, { headers: asUser(ana) });
      expectStatus(single, [200], "read the single item");
      expect(
        Bun.deepEquals(asRecord(single.json).ask, MERGE),
        `the single item has the ask: ${single.text}`,
      );

      // ── A question at the end is an ask, whatever the model says. The one of others is not. ──
      const question = "Should it also change on the website?";
      const asked = await result(
        w("question"),
        `I renamed the plan.\n\n**${question}**\n\n\`\`\`ts\nconst done = true;\n\`\`\``,
        () => NOTHING,
      );
      await expectAsk(asked, { needs: true, text: question }, "a question at the end");
      const quoted = await result(
        w("quoted"),
        'I answered Ben.\n\n## What now?\n> Can we ship?\n\nBen also asked "Is it safe?"\n```sh\nwhy?\n```',
        () => NOTHING,
      );
      await expectAsk(quoted, NEEDS_NOTHING, "questions in a quote, a heading and a code block");
      const long = await result(w("long"), "Read it.", () => ({
        needs: true,
        ask: `**Read** the\nplan ${"and more ".repeat(20)}`,
      }));
      await expectAsk(
        long,
        { needs: true, text: `Read the plan${" and more".repeat(8)}…` },
        "a long ask is one line of at most 90 characters",
      );

      // ── Nobody's result, and the one of a machine, are never read. ──
      await result(w("nobody"), "Merge it.", mergeAnswer, { requestedByUserId: undefined });
      await result(w("machine"), "Merge it.", mergeAnswer, { source: "workflow" });

      // ── An error of the model: each model is tried once, and nothing is stored. ──
      const failing = await result(w("error"), "Merge it?", () => {
        throw new MockLlmHttpError(400, "the model is not there");
      });
      const gaveUp = `[inbox-ask] ${failing.slice(0, 8)}: no answer (all-models-failed)`;
      expect(
        await pollUntil(async () => (await ctx.sutLog()).includes(gaveUp), 15_000),
        "the error of the model is not in the log",
      );
      expect(
        callsWith(w("error")).length === 3,
        `each model once: ${callsWith(w("error")).length} calls`,
      );
      await expectNoAsk(failing, "review", "a result that the model could not read");

      // ── No key for the chosen provider. ──
      const providerBack = await setConfig("INTERNAL_LLM_PROVIDER", "fireworks");
      const keyless = await result(w("keyless"), "Merge it?", mergeAnswer);
      const noKey = `[inbox-ask] ${keyless.slice(0, 8)}: no answer (no-credentials)`;
      expect(
        await pollUntil(async () => (await ctx.sutLog()).includes(noKey), 15_000),
        "the missing key is not in the log",
      );
      await expectNoAsk(keyless, "review", "a result without a key");
      await providerBack();

      // ── The setting off: no call, and no field. On again: the stored ask is back. ──
      const refused = await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key: "INBOX_ASK_ENABLED", value: "maybe" },
      });
      expectStatus(refused, [400], "INBOX_ASK_ENABLED takes only true and false");
      const settingBack = await setConfig("INBOX_ASK_ENABLED", "false");
      const unread = await result(w("unread"), "Merge it?", mergeAnswer);
      await expectNoAsk(ask, "review", "a stored ask while the setting is off");
      await settingBack();
      await expectAsk(ask, MERGE, "the stored ask after the setting is on again");

      // ── A newer answer in the same session never shows the old ask. ──
      const reply = { parentTaskId: ask, routingReason: "continuity" };
      let answerNow = () => {};
      const held = new Promise<void>((resolve) => {
        answerNow = resolve;
      });
      await result(w("newer"), "I merged it.", () => held.then(() => NOTHING), reply);
      expect(
        await pollUntil(async () => callsWith(w("newer")).length === 1, 15_000),
        "the model did not get the newer answer",
      );
      expect(
        String((await itemOf(ask))?.why).startsWith(w("newer")),
        "the item shows the newer answer",
      );
      await expectNoAsk(ask, "review", "the newer answer before the model read it");
      answerNow();
      await expectAsk(ask, NEEDS_NOTHING, "the newer answer");

      // ── What the setting, the flag and the rules kept away from the model. ──
      for (const word of ["unread", "nobody", "machine", "keyless"]) {
        expect(callsWith(w(word)).length === 0, `the model read the result "${word}"`);
      }
      await expectNoAsk(unread, "review", "a result from while the setting was off");

      // ── A comment of a person can answer the ask: it is away until Ana looks. ──
      const { github, pull } = codeHosts(ctx);
      answers.set(w("linked"), mergeAnswer);
      const linked = await start("Fix the checkout");
      expectStatus(
        await ctx.api("PATCH", `/api/tasks/${linked}/vcs`, { body: pr(PR) }),
        [200],
        "set the pull request",
      );
      await github("pull_request", { action: "opened", pull_request: pull(PR) });
      await finish(linked, { status: "completed", output: `${w("linked")}: ready` });
      await expectAsk(linked, MERGE, "a result on a pull request");
      await github("issue_comment", {
        action: "created",
        issue: { ...pull(PR), pull_request: {} },
        comment: {
          id: 1,
          body: "I merge it",
          user: { login: "robin" },
          html_url: `${pr(PR).vcsUrl}#issuecomment-1`,
          created_at: new Date().toISOString(),
        },
        sender: { login: "robin" },
      });
      await expectNoAsk(linked, "review", "a result after the comment of a person");
      const marks = (await itemOf(linked))?.marks as Row[];
      const lastReadAt = new Date().toISOString();
      expectStatus(
        await ctx.api("PATCH", "/api/inbox-state/bulk", {
          headers: asUser(ana),
          body: {
            userId: ana,
            items: marks.map((mark) => ({ ...mark, status: "open", lastReadAt })),
          },
        }),
        [200],
        "Ana looks at it",
      );
      await expectAsk(linked, MERGE, "the ask after Ana looked");

      // ── A question and a failure in a session with a stored ask. ──
      const waiting = await ctx.api("POST", "/api/approval-requests", {
        body: {
          title: `Inbox ask ${ctx.nonce}`,
          questions: [{ id: "go", type: "approval", label: "Go?" }],
          sourceTaskId: asked,
          approvers: { policy: "any" },
        },
      });
      expectStatus(waiting, [201], "ask in the session");
      const approval = asString(asRecord(asRecord(waiting.json).approvalRequest).id, "approval id");
      cleanup.add("cancel the question", async () => {
        await ctx.api("POST", `/api/approval-requests/${approval}/cancel`, { body: {} });
      });
      await expectNoAsk(asked, "blocking", "a question");
      const retry = await start("Try it", { parentTaskId: quoted, routingReason: "continuity" });
      await expectNoAsk(quoted, null, "running work", "working");
      await finish(retry, { status: "failed", failureReason: "Out of memory" });
      await expectNoAsk(quoted, "problem", "a failure");

      // ── Generic reads of the store are refused, it lasts 30 days, and the log has no text of an ask. ──
      const path = `/api/kv/_/inbox-ask/${linked}`;
      expectStatus(await ctx.api("GET", path, { agentId: agent }), [403], "a read by a lead");
      expectStatus(await ctx.api("GET", path), [403], "a read with the shared key");
      expectStatus(
        await ctx.api("PUT", path, { agentId: agent, body: { value: NEEDS_NOTHING } }),
        [403],
        "a write by a lead",
      );
      await withMcp(ctx, agent, async (mcp) => {
        const got = await callTool(mcp, "kv-get", { key: linked, namespace: "inbox-ask" });
        expect(got.isError && !got.text.includes(MERGE.text), `kv-get by a lead: ${got.text}`);
      });
      const row = ctx.db.get<{ expiresAt: number }>(
        sql`SELECT expires_at AS "expiresAt" FROM kv_entries
          WHERE namespace = 'inbox-ask' AND key = ${linked}`,
      );
      const days = (Number(row?.expiresAt) - Date.now()) / DAY;
      expect(days > 29 && days <= 30, `an ask is stored for ${days} days`);
      const log = await ctx.sutLog();
      for (const text of [MERGE.text, question]) {
        expect(!log.includes(text), `the log has the ask "${text}"`);
      }

      // ── The flag off again: no field. ──
      await flagOff();
      await expectNoAsk(linked, "review", "a stored ask while the flag is off");
    } finally {
      await cleanup.run();
    }
  },
};
