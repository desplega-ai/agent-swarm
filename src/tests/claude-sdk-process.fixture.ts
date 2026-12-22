import { appendFileSync } from "node:fs";
import { rename } from "node:fs/promises";

const mode = process.env.CLAUDE_SDK_FIXTURE_MODE;
const stateFile = process.env.CLAUDE_SDK_FIXTURE_STATE_FILE;
const sessionId = "11111111-1111-4111-8111-111111111111";

// Record every invocation, the `--version` probe included, before any exit, so
// a test can assert that no Claude child started at all.
if (stateFile) {
  appendFileSync(`${stateFile}.spawns`, `${JSON.stringify(process.argv.slice(2))}\n`);
}

if (process.argv.includes("--version")) {
  if (process.env.CLAUDE_SDK_FIXTURE_UNKNOWN_VERSION === "1") process.exit(1);
  console.log("2.1.263 (Claude Code)");
  process.exit(0);
}

if (!mode || !stateFile) {
  console.error("CLAUDE_SDK_FIXTURE_MODE and CLAUDE_SDK_FIXTURE_STATE_FILE are required");
  process.exit(2);
}

// The test polls for the state file and parses it as soon as it exists.
// Bun.write creates the file before filling it, so write-then-rename keeps
// the reader from ever seeing an empty file.
async function writeStateFile(path: string, state: Record<string, unknown>): Promise<void> {
  const temporaryPath = `${path}.tmp`;
  await Bun.write(temporaryPath, JSON.stringify(state));
  await rename(temporaryPath, path);
}

function writeMessage(message: Record<string, unknown>): void {
  console.log(JSON.stringify(message));
}

function assistantMessage(text: string, turn: number): Record<string, unknown> {
  return {
    type: "assistant",
    message: {
      id: `message-${turn}`,
      type: "message",
      role: "assistant",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: turn * 10,
        output_tokens: turn,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
    parent_tool_use_id: null,
    uuid: crypto.randomUUID(),
    session_id: sessionId,
  };
}

function resultMessage(
  result: string,
  turn: number,
  queuedTurnCount: number,
): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    duration_ms: turn,
    duration_api_ms: turn,
    is_error: false,
    num_turns: turn,
    result,
    stop_reason: "end_turn",
    total_cost_usd: turn / 1000,
    usage: {
      input_tokens: turn * 10,
      output_tokens: turn,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    queued_turn_count: queuedTurnCount,
    uuid: crypto.randomUUID(),
    session_id: sessionId,
    user_message_uuid: userUuids[turn - 1],
    // redirect-retry echoes only the singular id. A cumulative list would hide
    // coalesced inputs that a real singular result leaves unanswered.
    ...(mode === "redirect-error" ? { user_message_uuids: userUuids } : {}),
  };
}

function errorResultMessage(): Record<string, unknown> {
  return {
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: true,
    num_turns: 0,
    stop_reason: null,
    total_cost_usd: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    queued_turn_count: 0,
    errors: [],
    uuid: crypto.randomUUID(),
    session_id: sessionId,
  };
}

function emitInit(): void {
  writeMessage({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "claude-haiku-4-5",
    tools: [],
    mcp_servers: [],
    plugins: [],
    permissionMode: "bypassPermissions",
    slash_commands: [],
    apiKeySource: "none",
    cwd: process.cwd(),
    claude_code_version: "2.1.263",
    output_style: "default",
    skills: [],
    uuid: crypto.randomUUID(),
  });
}

function answerInitialize(requestId: string): void {
  writeMessage({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: {
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: [],
        models: [],
        account: {},
      },
    },
  });
}

const decoder = new TextDecoder();
let buffer = "";
let initialized = false;
let interrupts = 0;
const userMessages: string[] = [];
const userUuids: string[] = [];
const argv = process.argv.slice(2);

if (mode === "cancel") {
  const child = Bun.spawn(["/bin/sleep", "60"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  await writeStateFile(stateFile, { fixturePid: process.pid, childPid: child.pid });
}

async function handleLine(line: string): Promise<boolean> {
  if (!line.trim()) return false;
  const message = JSON.parse(line) as {
    type?: string;
    request_id?: string;
    uuid?: string;
    request?: { subtype?: string };
    message?: { content?: unknown };
  };
  if (message.type === "control_request" && message.request?.subtype === "initialize") {
    answerInitialize(message.request_id ?? "fixture-initialize");
    if (!initialized) {
      initialized = true;
      emitInit();
    }
    return false;
  }
  if (
    message.type === "control_request" &&
    message.request?.subtype === "interrupt" &&
    mode?.startsWith("redirect")
  ) {
    interrupts++;
    writeMessage({
      type: "control_response",
      response: {
        subtype: mode === "redirect-error" ? "error" : "success",
        request_id: message.request_id,
        ...(mode === "redirect-error"
          ? { error: "fixture interrupt rejected" }
          : { response: { still_queued: [] } }),
      },
    });
    if (mode === "redirect-error") return false;
    // Exercise the receipt/result gap. The redirect must not be sent into
    // the interrupted turn, whose final result reports no queued work.
    await writeStateFile(`${stateFile}.interrupt`, { interrupts });
    await Bun.sleep(mode === "redirect-cancel" ? 500 : 30);
    writeMessage(resultMessage("interrupted", 1, 0));
    return false;
  }
  if (message.type !== "user") return false;
  const content = message.message?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter(
              (block): block is { type: "text"; text: string } =>
                typeof block === "object" &&
                block !== null &&
                (block as { type?: unknown }).type === "text" &&
                typeof (block as { text?: unknown }).text === "string",
            )
            .map((block) => block.text)
            .join("")
        : "";
  userMessages.push(text);
  userUuids.push(message.uuid ?? "");

  if (mode === "coalesce") {
    await writeStateFile(stateFile, { argv, userMessages });
    if (userMessages.length === 2) {
      // Singular echo of the first input. The second stays unanswered.
      writeMessage(assistantMessage("partial", 1));
      writeMessage(resultMessage("partial", 1, 0));
    } else if (userMessages.length >= 3) {
      // Singular echo of the last merged input, with no UUID list.
      writeMessage(assistantMessage("coalesced", userMessages.length));
      writeMessage(resultMessage("coalesced", userMessages.length, 0));
    }
    return false;
  }

  if (mode?.startsWith("redirect")) {
    await writeStateFile(stateFile, { argv, userMessages, interrupts });
    if (userMessages.length === 1) {
      writeMessage(assistantMessage("working", 1));
    } else if (mode !== "redirect-retry" || text === "finish") {
      writeMessage(assistantMessage(`accepted:${text}`, userMessages.length));
      writeMessage(resultMessage(`accepted:${text}`, userMessages.length, 0));
    }
    return false;
  }

  if (mode === "finish") {
    await writeStateFile(stateFile, { userMessages });
    return false;
  }

  if (mode === "stderr-error") {
    writeMessage(errorResultMessage());
    await Bun.sleep(25);
    console.error("Error: rate limit exceeded in fixture stderr tail");
    return true;
  }

  if (mode !== "queue" || userMessages.length < 3) return false;
  await writeStateFile(stateFile, { argv, userMessages });
  for (let index = 0; index < userMessages.length; index++) {
    const turn = index + 1;
    writeMessage(assistantMessage(`accepted:${userMessages[index]}`, turn));
    writeMessage(resultMessage(`accepted:${userMessages[index]}`, turn, 2 - index));
    if (turn === 2) {
      writeMessage({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 1234, post_tokens: 321 },
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
    }
  }
  return true;
}

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (await handleLine(line)) process.exit(0);
    newline = buffer.indexOf("\n");
  }
}

if (buffer.trim()) await handleLine(buffer);

// The turn outlives its input: the reply and the cost arrive only after EOF.
if (mode === "finish") {
  writeMessage(assistantMessage("DONE", 1));
  writeMessage(resultMessage("DONE", 1, 0));
}
