import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { sessionListParams, sessionTreeKey } from "../api/hooks/session-query-keys";
import {
  getSessionsShownSources,
  sessionsFilterActive,
  sessionsFilterParams,
} from "./sessions-show";

// A real localStorage, so "fresh storage" means no stored filter.
GlobalRegistrator.register();
beforeEach(() => localStorage.clear());
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

describe("sessions shown sources", () => {
  test("fresh storage shows the dashboard sources only, so an unseen source is hidden", () => {
    expect(getSessionsShownSources()).toEqual(["comb", "ui"]);
    expect(sessionsFilterParams("mine", getSessionsShownSources())).toEqual({
      showSource: "comb,ui",
    });
    expect(sessionsFilterActive("mine", getSessionsShownSources())).toBe(false);
    // The server keeps only the listed sources, so github (never ticked) stays out.
    expect(sessionListParams({ scope: "tree", triage: "inbox" }).showSource).toBe("comb,ui");
    expect(sessionTreeKey("u1", "mine")).toEqual(["session-tree", "u1", "mine", "comb,ui"]);
  });
});
