import { describe, expect, test } from "bun:test";
import { createSseParser, type SseMessage } from "./sse";

const encoder = new TextEncoder();

/** Every message the parser dispatches for these chunks. */
function parse(chunks: Uint8Array[]): SseMessage[] {
  const messages: SseMessage[] = [];
  const parser = createSseParser((message) => messages.push(message));
  for (const chunk of chunks) parser.push(chunk);
  return messages;
}

const SAMPLE = [
  ": ping",
  "",
  "event: ready",
  'data: {"driveId":"d1","at":"2026-09-30T10:00:00.000Z"}',
  "",
  ": ping",
  "",
  "event: file.changed",
  'data: {"path":"/notes/é.md"}',
  "",
  "data: line one",
  "data:line two",
  "data",
  "",
  "id: 7",
  "event: comment.changed",
  'data: {"commentId":"c1"}',
  "",
  "event: comment.changed",
  "retry: 100",
  "unknown: field",
  'data: {"commentId":"c2"}',
  "",
  "event: ready",
  "",
  "event: partial",
  "data: never dispatched",
].join("\n");

const EXPECTED: SseMessage[] = [
  { event: "ready", data: '{"driveId":"d1","at":"2026-09-30T10:00:00.000Z"}', id: undefined },
  { event: "file.changed", data: '{"path":"/notes/é.md"}', id: undefined },
  { event: "message", data: "line one\nline two\n", id: undefined },
  { event: "comment.changed", data: '{"commentId":"c1"}', id: "7" },
  { event: "comment.changed", data: '{"commentId":"c2"}', id: "7" },
];

describe("createSseParser", () => {
  test("dispatches on a blank line, joins data lines, and skips pings and empty events", () => {
    expect(parse([encoder.encode(SAMPLE)])).toEqual(EXPECTED);
  });

  test("gives the same events for a split at every byte offset", () => {
    const bytes = encoder.encode(SAMPLE);
    for (let offset = 0; offset <= bytes.length; offset++) {
      const chunks = [bytes.slice(0, offset), bytes.slice(offset)];
      expect(parse(chunks)).toEqual(EXPECTED);
    }
  });
});
