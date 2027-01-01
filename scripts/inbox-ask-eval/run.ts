/**
 * How often is the line "what does this result need from me" wrong? Run it by hand after a change
 * of the prompt or of the models. Each example is one call to the first configured model.
 *
 *   bun scripts/inbox-ask-eval/run.ts [examples.jsonl]
 *
 * It takes the key and the model as the API does (ANTHROPIC_API_KEY, INTERNAL_LLM_PROVIDER,
 * TASK_AUTO_TITLE_MODEL and so on). A line of the file is {id, title, text, needs}. The output has
 * ids and never a text, so the file can also have real results.
 */
import { resolveCredentials } from "../../src/utils/internal-ai/credentials";
import { generateInboxAsk } from "../../src/utils/internal-ai/inbox-ask";
import { buildTaskTitlePlan, TASK_TITLE_TIMEOUT_MS } from "../../src/utils/internal-ai/task-title";

type Example = { id: string; title: string; text: string; needs: boolean };

const AT_ONCE = 4;

const file = process.argv[2] ?? `${import.meta.dir}/examples.jsonl`;
const examples = Bun.JSONL.parse(await Bun.file(file).text()) as Example[];

const plan = buildTaskTitlePlan();
const [credential] = await resolveCredentials({ kinds: plan.map(({ kind }) => kind), limit: 1 });
const model = plan.find(({ kind }) => kind === credential?.kind)?.models[0];
if (!credential || !model) {
  console.error("No key for a model. Set one, for example ANTHROPIC_API_KEY.");
  process.exit(1);
}

// The helpers under it log each call.
const print = console.log;
console.log = () => {};
console.error = () => {};

const wrong = { missed: [] as string[], falseAsk: [] as string[], failed: [] as string[] };
const queue = [...examples];
const work = async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { id, title, text, needs } = next;
    const result = await generateInboxAsk({
      title,
      output: text,
      plan: [{ kind: credential.kind, models: [model] }],
      signal: AbortSignal.timeout(TASK_TITLE_TIMEOUT_MS),
    });
    if (!result.ok) wrong.failed.push(id);
    else if (needs && !result.value.needs) wrong.missed.push(id);
    else if (!needs && result.value.needs) wrong.falseAsk.push(id);
  }
};
await Promise.all(Array.from({ length: AT_ONCE }, work));

const asks = examples.filter(({ needs }) => needs).length;
const line = (name: string, ids: string[], of: number) =>
  print(`${name}: ${ids.length} of ${of}${ids.length ? ` (${ids.toSorted().join(", ")})` : ""}`);
print(`Model: ${model}`);
line("Asks missed", wrong.missed, asks);
line("False asks", wrong.falseAsk, examples.length - asks);
line("Unclear or failed calls", wrong.failed, examples.length);
