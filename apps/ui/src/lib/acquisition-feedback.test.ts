import { expect, test } from "bun:test";
import { acquisitionFeedback } from "./acquisition-feedback";

const base = {
  submissionId: "submission-1",
  userId: "user-1",
  detail: "  A friend's Discord  ",
  orgName: "Acme",
  swarmVersion: "1.2.3",
};

test("an Other answer carries its text on a second message line", () => {
  const input = acquisitionFeedback({ ...base, source: "other", surface: "setup" });
  expect(input).toMatchObject({
    submission_id: "submission-1",
    user_id: "user-1",
    org_name: "Acme",
    swarm_version: "1.2.3",
    newsletter_consent: false,
    acquisition_source: "other",
    message: "[acquisition] source=other surface=setup\nA friend's Discord",
  });
});

test("an AI assistant answer names the assistant and carries the prompt on a second line", () => {
  const input = acquisitionFeedback({
    ...base,
    source: "ai_assistant",
    assistant: "chatgpt",
    surface: "home_card",
  });
  expect(input.message).toBe(
    "[acquisition] source=ai_assistant assistant=chatgpt surface=home_card\nA friend's Discord",
  );
});

test("other sources drop the text and the assistant", () => {
  const input = acquisitionFeedback({
    ...base,
    source: "github",
    assistant: "chatgpt",
    surface: "setup",
  });
  expect(input.message).toBe("[acquisition] source=github surface=setup");
});
