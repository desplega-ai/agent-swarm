import { afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
});

const { readStoredUiFont, storeUiFont, UI_FONT_STORAGE_KEY } = await import("./ui-font");

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-font");
});

test("a stored choice survives a reload, and the default clears the key", () => {
  storeUiFont("opendyslexic");
  expect(localStorage.getItem(UI_FONT_STORAGE_KEY)).toBe("opendyslexic");
  expect(readStoredUiFont()).toBe("opendyslexic");

  storeUiFont("hive");
  expect(localStorage.getItem(UI_FONT_STORAGE_KEY)).toBeNull();
  expect(readStoredUiFont()).toBe("hive");
});
