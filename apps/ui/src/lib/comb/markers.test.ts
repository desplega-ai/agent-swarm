import { describe, expect, test } from "bun:test";
import { hasSwarmMarker, isSentToSwarm, sentReplyTaskId } from "./markers";

const TASK_ID = "0b8e1f5c-3d2a-4c6b-9e7f-1a2b3c4d5e6f";

describe("@swarm marker", () => {
  test("matches at the start, in the middle, and in any case", () => {
    expect(hasSwarmMarker("@swarm tighten this")).toBe(true);
    expect(hasSwarmMarker("please ask @swarm to fix it")).toBe(true);
    expect(hasSwarmMarker("line one\n@SWARM line two")).toBe(true);
  });

  test("does not match inside a word or a longer name", () => {
    expect(hasSwarmMarker("mail me@swarm.local")).toBe(false);
    expect(hasSwarmMarker("@swarmbot do it")).toBe(false);
    expect(hasSwarmMarker("no marker here")).toBe(false);
  });
});

describe("sent marker", () => {
  test("a thread is sent when a reply by another author opens with the marker", () => {
    const sent = { body: `[comb:sent task=${TASK_ID}] Sent to the swarm.`, author: "swarm" };
    const thanks = { body: "thanks", author: "x" };
    expect(isSentToSwarm({ author: "human", replies: [thanks] })).toBe(false);
    expect(isSentToSwarm({ author: "human", replies: [thanks, sent] })).toBe(true);
    expect(sentReplyTaskId({ author: "human" }, sent)).toBe(TASK_ID);
  });
});
