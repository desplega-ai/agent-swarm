import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { loadModelsSnapshot } from "../../lib/models-snapshot";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

mock.module("@/components/shared/provider-icon", () => require("./provider-icon"));
mock.module("@/components/ui/badge", () => require("../ui/badge"));
mock.module("@/components/ui/button", () => require("../ui/button"));
mock.module("@/components/ui/command", () => require("../ui/command"));
mock.module("@/components/ui/dialog", () => require("../ui/dialog"));
mock.module("@/components/ui/popover", () => require("../ui/popover"));
mock.module("@/lib/cost-format", () => require("../../lib/cost-format"));
mock.module("@/lib/utils", () => require("../../lib/utils"));

const { ModelCombobox } = await import("./model-combobox");
const { findModelOption, modelGroupsForSchedule } = await import("../../lib/agent-runtime-models");

const groups = modelGroupsForSchedule(null);

function render(value: string) {
  return renderToStaticMarkup(
    <ModelCombobox
      value={value}
      onChange={() => {}}
      groups={groups}
      selected={findModelOption(value, groups)}
      placeholder="Default"
      clearLabel="Default"
      creatable
    />,
  );
}

describe("ModelCombobox", () => {
  // Inside a <form> (the schedule dialogs) a submit-type trigger would submit it.
  test("its trigger never submits an enclosing form", () => {
    expect(render("")).toContain('type="button"');
  });
});
