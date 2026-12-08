import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, initDb } from "../be/db";
import { resolveTemplate } from "../prompts/resolver";

// Side-effect imports: register all templates from each source
import "../gitlab/templates";
import "../bitbucket/templates";
import "../agentmail/templates";
import "../linear/templates";
import "../heartbeat/templates";
import "../tools/templates";
import "../commands/templates";
import "../slack/templates";
import "../integrations/chat-sdk/templates";
import "../prompts/session-templates";

const TEST_DB_PATH = "./test-prompt-remaining.sqlite";

/**
 * Re-register all templates by dynamically re-evaluating template modules.
 * Needed because other test files may call clearTemplateDefinitions() in parallel.
 */
async function ensureTemplatesRegistered(): Promise<void> {
  // Always re-import all template modules unconditionally.
  // Other test files (prompt-template-resolver, prompt-template-session) call
  // clearTemplateDefinitions() in beforeEach/beforeAll, and since Bun shares
  // module state across parallel test files, a single-template check is racy.
  const ts = Date.now();
  await import(`../gitlab/templates?t=${ts}`);
  await import(`../bitbucket/templates?t=${ts}`);
  await import(`../agentmail/templates?t=${ts}`);
  await import(`../linear/templates?t=${ts}`);
  await import(`../heartbeat/templates?t=${ts}`);
  await import(`../tools/templates?t=${ts}`);
  await import(`../commands/templates?t=${ts}`);
  await import(`../slack/templates?t=${ts}`);
  await import(`../integrations/chat-sdk/templates?t=${ts}`);
  await import(`../prompts/session-templates?t=${ts}`);
}

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {
      // File doesn't exist
    }
  }
  initDb(TEST_DB_PATH);
});

beforeEach(async () => {
  await ensureTemplatesRegistered();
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
});

// ============================================================================
// Registration verification
// ============================================================================

describe("template registration — all sources", () => {
  // Prompt v2 deleted `system.agent.system`. The bot-token provenance rule now
  // lives in the `code-quality` skill, which the repository section points at.
  test("the code-quality skill requires bot-token provenance for GitHub review replies", async () => {
    const skillPath = `${import.meta.dir}/../../templates/skills/code-quality/content.md`;
    const content = await Bun.file(skillPath).text();

    expect(content).toContain("gh api user --jq .login");
    expect(content).toContain("$" + "{GITHUB_BOT_NAME:-agent-swarm-bot}");
    expect(content).toContain("GITHUB_TOKEN");
    expect(content).toContain("<!-- agent-swarm:review-ack -->");
    expect(content).toContain("must not author swarm review replies");
  });

  test("Bitbucket templates resolve with no unresolved variables", async () => {
    const shared = {
      pr_id: 42,
      pr_title: "Fix retry",
      repo: "acme-ws/widgets",
      username: "Dana",
      pr_url: "https://bitbucket.org/acme-ws/widgets/pull-requests/42",
    };
    const pr = { ...shared, source_branch: "feat", target_branch: "main", context_section: "" };
    for (const id of ["bitbucket.pull_request.opened", "bitbucket.pull_request.review_requested"]) {
      const result = await resolveTemplate(id, pr);
      expect(result.skipped).toBe(false);
      expect(result.unresolved).toEqual([]);
      expect(result.text).toContain("[Bitbucket PR #42]");
      expect(result.text).toContain("api.bitbucket.org/2.0/repositories/acme-ws/widgets");
    }
    const comment = await resolveTemplate("bitbucket.comment.mentioned", {
      ...shared,
      location_section: "File: src/a.ts:3\n",
      context: "please fix",
      existing_task_note: "",
    });
    expect(comment.unresolved).toEqual([]);
    expect(comment.text).toContain("File: src/a.ts:3");
    expect(comment.text).toContain("please fix");
  });

  test("Heartbeat checklist puts the live status after the standing orders and instructions", async () => {
    // The status changes every tick; the orders and instructions usually do
    // not, so they lead the text and the status goes last.
    const { text } = await resolveTemplate("heartbeat.checklist", {
      system_status: "STATUS_MARKER",
      heartbeat_content: "ORDERS_MARKER",
    });
    const orders = text.indexOf("ORDERS_MARKER");
    const instructions = text.indexOf("## Instructions");
    const status = text.indexOf("## Current System Status");
    expect(orders).toBeGreaterThan(-1);
    expect(instructions).toBeGreaterThan(orders);
    expect(status).toBeGreaterThan(instructions);
    expect(text.trimEnd()).toEndWith("STATUS_MARKER");
  });
});

// ============================================================================
// Backward compatibility — byte-identical output
// ============================================================================

describe("GitLab — backward compatibility", () => {
  test("gitlab.comment.mentioned produces expected output", async () => {
    const result = await resolveTemplate("gitlab.comment.mentioned", {
      entity_label: "MR #5",
      username: "dev1",
      repo: "group/project",
      target_url: "https://gitlab.com/group/project/-/merge_requests/5",
      context: "Can you look at this?",
      existing_task_note: "\n\n_Note: There's an active task (task-abc) for this MR #5._",
    });

    expect(result.skipped).toBe(false);

    const expected = `[GitLab Comment on MR #5] dev1 mentioned bot

Repo: group/project
URL: https://gitlab.com/group/project/-/merge_requests/5

Comment:
Can you look at this?

_Note: There's an active task (task-abc) for this MR #5._

**Delegation instruction:** As the lead agent, analyze this and decide whether to handle it yourself or delegate to a worker agent. Use \`send-task\` to delegate with clear instructions.`;

    expect(result.text).toBe(expected);
  });
});

describe("AgentMail — backward compatibility", () => {
  test("agentmail.email.followup produces expected output", async () => {
    const result = await resolveTemplate("agentmail.email.followup", {
      from: "user@example.com",
      subject: "Re: Hello",
      inbox_id: "inbox@mail.example.com",
      thread_id: "thread-123",
      preview: "Thanks for the reply!",
    });

    expect(result.skipped).toBe(false);

    const expected = `[AgentMail] Follow-up email in thread

From: user@example.com
Subject: Re: Hello
Inbox: inbox@mail.example.com
Thread: thread-123

Thanks for the reply!`;

    expect(result.text).toBe(expected);
  });
});

describe("Linear — backward compatibility", () => {
  test("linear.issue.followup produces expected output", async () => {
    const result = await resolveTemplate("linear.issue.followup", {
      issue_identifier: "ENG-123",
      issue_title: "Fix login bug",
      issue_url: "https://linear.app/team/issue/ENG-123",
      user_message: "Can you also check the OAuth flow?",
    });

    expect(result.skipped).toBe(false);

    const expected = `[Linear ENG-123] Follow-up: Fix login bug

Source: Linear (Agent Session follow-up)
URL: https://linear.app/team/issue/ENG-123

User message:
Can you also check the OAuth flow?

Original issue: ENG-123 \u2014 Fix login bug`;

    expect(result.text).toBe(expected);
  });
});

describe("Runner triggers — backward compatibility", () => {
  test("task.trigger.assigned produces expected output", async () => {
    const result = await resolveTemplate("task.trigger.assigned", {
      work_on_task_cmd: "/work-on-task",
      task_id: "abc123",
      task_desc_section: '\n\nTask: "Fix the bug"',
      output_instructions:
        '\n\nWhen done, use `store-progress` with status: "completed" and include your output.',
    });

    expect(result.skipped).toBe(false);

    const expected = `/work-on-task abc123

Task: "Fix the bug"

When done, use \`store-progress\` with status: "completed" and include your output.`;

    expect(result.text).toBe(expected);
  });
});
