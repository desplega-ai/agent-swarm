import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";

/**
 * The `/work-on-task` turn prompt rides in the first message of every task session, so its
 * body stays small. The seeded skill holds only what a manual call needs. The rules every task
 * needs are in the worker and lead system prompts. The resume rules are a template of their
 * own, which the runner appends to the prompt of a resume task only.
 */

const RESUME_MARKER = "Resuming (a resume task";
const SYSTEM_RULES = [
  "A task that names a skill",
  "Your closing call",
  "Write times in the requester's timezone",
];

async function defaultBody(ctx: ScenarioContext, eventType: string): Promise<string> {
  const response = await ctx.api("POST", "/api/prompt-templates/preview", { body: { eventType } });
  expectStatus(response, [200], `preview ${eventType}`);
  return String(asRecord(response.json).rendered);
}

export const knowledgeWorkOnTaskSplit: Scenario = {
  name: "knowledge-work-on-task-split",
  order: 531,
  async run(ctx) {
    const response = await ctx.api("GET", "/api/skills?fields=full&search=work-on-task");
    expectStatus(response, [200], "read the seeded work-on-task skill");
    const skill = asRecords(response.json, "skills").find((s) => s.name === "work-on-task");
    const content = String(skill?.content ?? "");
    expect(content.includes("The taskId follows the command"), "work-on-task skill is not seeded");
    expect(
      content.length < 900,
      `work-on-task rides in every task prompt and is ${content.length} chars`,
    );
    expect(!content.includes(RESUME_MARKER), "work-on-task still carries the resume rules");
    for (const rule of SYSTEM_RULES) {
      expect(!content.includes(rule), `work-on-task repeats the system prompt rule "${rule}"`);
    }

    const guidance = await defaultBody(ctx, "task.resumption.guidance");
    expect(
      guidance.includes(RESUME_MARKER) && guidance.includes("list-script-runs"),
      `task.resumption.guidance lacks the resume rules: ${guidance.slice(0, 200)}`,
    );

    for (const eventType of ["system.agent.worker", "system.agent.lead"]) {
      const body = await defaultBody(ctx, eventType);
      for (const rule of SYSTEM_RULES) {
        expect(body.includes(rule), `${eventType} lacks the rule "${rule}"`);
      }
      expect(!body.includes(RESUME_MARKER), `${eventType} carries the resume rules`);
    }
  },
};
