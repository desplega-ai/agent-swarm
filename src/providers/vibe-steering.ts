import { join } from "node:path";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { AcpSteerContext } from "./acp-targets";
import type { SteerDelivery, SteerDeliveryResult } from "./types";

/**
 * Live steering for Vibe, measured against vibe-acp 3.2.9.
 *
 * vibe-acp refuses a second `session/prompt` while a turn runs (-31010), so a
 * message goes in through two Vibe hooks on the main agent:
 *
 * - `post_llm` fires after every model response. A `deny` with a reason makes
 *   Vibe discard that response (its tool calls never run) and call the model
 *   again with the reason as a user message.
 * - `post_agent` fires when the turn is about to end. A `deny` continues it.
 *
 * Both hooks post their payload to the worker over a socket and print its
 * answer. The worker first claims each waiting message at the API, which refuses
 * one that a finished task already turned into a follow-up.
 *
 * Vibe drops a `deny` without a word when another hook has spent the turn's
 * retries. It records the text in its transcript only for a retry it makes. So a
 * message counts as delivered when the next hook run, which follows the next
 * model response, finds it there. Anything else is undelivered and is promoted.
 *
 * Vibe's app server has a native `turn/steer` that vibe-acp does not expose. Once
 * it does, replace this file with it: https://github.com/mistralai/mistral-vibe/issues/1894
 * and https://github.com/mistralai/mistral-vibe/issues/1542.
 */

/** The retries both hooks share per turn. Vibe silently drops a fourth `deny`. A task is one turn. */
const MAX_DELIVERIES = 3;
/** A `deny` on a turn's last model call fails the turn: call 1000, as the swarm sets no `max_turns`. */
const MODEL_CALL_LIMIT = 990;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Vibe cuts a hook off after 5 seconds and keeps the response; curl gives up before that. */
function buildVibeHooksToml(socket: string): string {
  const command = `curl -q -sS --fail --max-time 4 --noproxy '*' -H 'Expect:' --unix-socket ${shellQuote(socket)} --data-binary @- http://worker/`;
  return ["post_llm", "post_agent"]
    .map(
      (type) => `[[hooks]]
name = "swarm-steering-${type}"
type = "${type}"
match = "main"
command = ${JSON.stringify(command)}
timeout = 5
`,
    )
    .join("\n");
}

/** The fields the worker reads from a Vibe hook payload. */
interface HookPayload {
  hook_event_name: string;
  parent_session_id?: string | null;
  transcript_path?: string;
}

interface PendingSteer {
  text: string;
  claim: SteerDelivery["claim"];
  resolve: (result: SteerDeliveryResult) => void;
}

/** How often Vibe's transcript holds `text`: in its journal, or in a chunk a long journal was folded into. */
async function countRecorded(transcript: string | undefined, text: string): Promise<number> {
  if (!transcript) return 0;
  const recorded = `"text":${JSON.stringify(text)}`;
  let count = 0;
  try {
    const files = new Bun.Glob("{journal,chunks}/*.{jsonl,json,json.gz}");
    for await (const path of files.scan({ cwd: transcript, absolute: true })) {
      try {
        const bytes = await Bun.file(path).bytes();
        const plain = path.endsWith(".gz") ? Bun.gunzipSync(bytes) : bytes;
        count += new TextDecoder().decode(plain).split(recorded).length - 1;
      } catch {} // Vibe folded this journal away; the text is in a chunk.
    }
  } catch {} // No transcript: nothing is proven.
  return count;
}

/** The worker's side of one session's steering hooks. */
export class VibeSteering {
  private modelCalls = 0;
  private deliveries = 0;
  /** Messages no hook has taken yet, in arrival order. */
  private readonly waiting = new Set<PendingSteer>();
  /** The delivery the next hook run proves or refutes. `before`: how often the transcript held its text. */
  private open: { steers: PendingSteer[]; text: string; before: number } | undefined;
  private server: Bun.Server<undefined> | undefined;
  /** Runs are answered one at a time: one that Vibe cut off can still wait for its claims. */
  private lastAnswer: Promise<unknown> = Promise.resolve();
  /** Why this session cannot take a message. */
  private disabled: string | undefined;

  private constructor() {}

  /** Installs the hooks in VIBE_HOME. Never throws: without them the session runs unsteered. */
  static async install(
    vibeHome: string,
    env: Record<string, string | undefined>,
  ): Promise<VibeSteering> {
    const steering = new VibeSteering();
    try {
      if (!Bun.which("curl", { PATH: env.PATH ?? "" })) throw new Error("no curl on PATH");
      const socket = join(vibeHome, "steering.sock");
      steering.server = Bun.serve({
        unix: socket,
        fetch: async (request) => {
          const payload = (await request.json()) as HookPayload;
          const answer = steering.lastAnswer.then(() => steering.answerHook(payload));
          steering.lastAnswer = answer.catch(() => {});
          return new Response(await answer);
        },
      });
      await Bun.write(join(vibeHome, "hooks.toml"), buildVibeHooksToml(socket), { mode: 0o600 });
    } catch (error) {
      steering.disabled = `Vibe steering hook setup failed: ${error}`;
      console.warn(`\x1b[33m[vibe]\x1b[0m ${steering.disabled}`);
    }
    return steering;
  }

  /** The ACP target's `steer` hook. Settles on the transcript's proof, or when the session ends. */
  readonly steer = async ({ delivery }: AcpSteerContext): Promise<SteerDeliveryResult> => {
    if (delivery.mode !== "steer") {
      return { delivered: false, reason: `vibe supports steer only, not ${delivery.mode}` };
    }
    if (this.disabled) return { delivered: false, reason: this.disabled };
    return new Promise((resolve) => {
      this.waiting.add({ text: delivery.text, claim: delivery.claim, resolve });
      console.log("[vibe] A steering message waits for the next hook run");
    });
  };

  /** Settles every message left as undelivered: the session ended without proof of its delivery. */
  close(): void {
    this.disabled = "The Vibe session has ended";
    void this.server?.stop(true);
    const ended = "The Vibe turn ended before";
    this.settleOpen(`${ended} the model answered the steering message`);
    for (const steer of this.waiting) {
      steer.resolve({
        delivered: false,
        reason: `${ended} its hook delivered the steering message`,
      });
    }
    this.waiting.clear();
  }

  /** One hook run: settles the delivery before it, then answers with the next one, if any. */
  private async answerHook(payload: HookPayload): Promise<string> {
    if (payload.parent_session_id) return ""; // a subagent
    if (payload.hook_event_name === "post_llm") this.modelCalls += 1;
    if (this.open) {
      const { text, before } = this.open;
      const recorded = (await countRecorded(payload.transcript_path, text)) > before;
      this.settleOpen(
        recorded
          ? undefined
          : "Vibe dropped the steering message: another hook spent the turn's retries",
      );
    }
    if (this.deliveries >= MAX_DELIVERIES || this.modelCalls >= MODEL_CALL_LIMIT) return "";
    const batch = [...this.waiting];
    const claims = await Promise.all(batch.map((steer) => this.claim(steer)));
    const steers = batch.filter((_, index) => claims[index]);
    if (steers.length === 0) return "";
    const text = steers.map((steer) => steer.text).join("\n\n");
    const before = await countRecorded(payload.transcript_path, text);
    // The session can end during these waits: `close` has then settled every message.
    if (this.disabled) return "";
    for (const steer of steers) this.waiting.delete(steer);
    this.deliveries += 1;
    this.open = { steers, text, before };
    return JSON.stringify({
      decision: "deny",
      reason: text,
      system_message: `swarm-steering sent ${steers.length} message(s)`,
    });
  }

  /** Whether this session may hand the message to the model. */
  private async claim(steer: PendingSteer): Promise<boolean> {
    try {
      const claimed = (await steer.claim?.("steer")) ?? true;
      if (!claimed && this.waiting.delete(steer)) {
        const reason = "The task ended first, so the message became a follow-up";
        steer.resolve({ delivered: false, reason });
      }
      return claimed;
    } catch (error) {
      // The message keeps waiting, and the next hook run claims it again.
      console.warn(`\x1b[33m[vibe]\x1b[0m Will claim again: ${scrubSecrets(String(error))}`);
      return false;
    }
  }

  /** Settles the open delivery: delivered, or undelivered for `reason`. */
  private settleOpen(reason?: string): void {
    for (const steer of this.open?.steers ?? []) {
      steer.resolve(reason ? { delivered: false, reason } : { delivered: true, mode: "steer" });
    }
    this.open = undefined;
  }
}
