import { describe, expect, test } from "bun:test";
import type { AppDetail, AppListItem } from "@/api/types";
import { appTitle } from "./app-title";

const item: AppListItem = { id: "a", name: "ai-visibility-tracker", createdAt: "", updatedAt: "" };
const detail = (title?: string) =>
  ({ ...item, definition: { models: {}, ...(title ? { title } : {}) } }) as AppDetail;

describe("appTitle", () => {
  test("shows the title of a list item and of a detail", () => {
    expect(appTitle({ ...item, title: "AI Visibility" })).toBe("AI Visibility");
    expect(appTitle(detail("AI Visibility"))).toBe("AI Visibility");
  });

  test("falls back to the name", () => {
    expect(appTitle(item)).toBe("ai-visibility-tracker");
    expect(appTitle(detail())).toBe("ai-visibility-tracker");
    // A definition that needs repair can be a string or null.
    expect(appTitle({ ...item, definition: null } as unknown as AppDetail)).toBe(item.name);
  });
});
