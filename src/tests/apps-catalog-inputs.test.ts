import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

const fixture = (name: string) => Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).json();

const definition = await fixture("catalog-inputs-definition.json.txt");

async function issuesFor(input: unknown) {
  const parsed = await parseAppDefinition(input);
  return parsed.success ? [] : parsed.issues;
}

const el = (id: string) => `pages.main.elements.${id}`;

describe("searchable and multi Select", () => {
  test("an app filtering a Table by a multi Select and a searchable Select passes validation", async () => {
    const issues = await issuesFor(definition);
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });
});

describe("Form file fields", () => {
  function formApp(field: Record<string, unknown>) {
    return {
      models: { deal: { columns: { contract: { kind: "string" } } } },
      pages: {
        main: {
          title: "Main",
          root: "form",
          elements: {
            form: {
              type: "Form",
              props: {
                id: "deal",
                fields: [{ name: "contract", label: "Contract", kind: "file", ...field }],
                onSubmit: [
                  {
                    action: "app.mutate",
                    params: {
                      model: "deal",
                      op: "create",
                      values: { contract: { $form: "contract" } },
                    },
                  },
                ],
              },
            },
          },
        },
      },
      defaultPage: "main",
    };
  }
  const dirPath = `${el("form")}.props.fields.0.dir`;

  test("the plan's upload field validates", async () => {
    const issues = await issuesFor(
      formApp({
        dir: "/apps/deals/uploads",
        accept: [".pdf", "image/*"],
        multiple: false,
        source: "upload",
        required: true,
      }),
    );
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });

  test.each(["upload"])("requires dir with source %s", async (source) => {
    const issues = await issuesFor(formApp(source ? { source } : {}));
    expect(issues.map((i) => i.path)).toContain(dirPath);
  });

  test("a pick-only field needs no dir", async () => {
    expect(await issuesFor(formApp({ source: "pick" }))).toEqual([]);
  });
});
