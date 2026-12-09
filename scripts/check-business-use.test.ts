import { describe, expect, test } from "bun:test";
import { checkBusinessUse } from "./check-business-use";

const preamble = `import { ensure as event } from "../utils/business-use";`;
const inspect = (text: string) =>
  checkBusinessUse({ "src/http/control.ts": `${preamble}\n${text}` });

describe("serialized business-use callback scope", () => {
  test("accepts parameters, nested bindings, standard globals, erased types, and unrelated validators", () => {
    const result = inspect(`
      const unrelated = { validator: (data) => captured(data) };
      function sameName(event: any) { event({ validator: () => outside }); }
      event({ data: { outside }, validator: (data: Payload, ctx: Context) => {
        const { deps: rows } = ctx;
        const values = rows.map(({ data: value }) => value.count);
        const obj = { count: values.length };
        return Math.max(...values) >= data.minimum && obj.count > 0;
      }, filter: (data, ctx) => ctx.deps.some((item) => item.id === data.id) });
      event({ filter: false });
    `);
    expect(result).toEqual({ failures: [], callbacks: 2 });
  });

  test("rejects imports, constants, shorthand captures, computed names, and nested closure captures", () => {
    const result = inspect(`
      import { validate } from "./helpers";
      const minimum = 5, captured = true, dynamic = "ok", outer = 1;
      event({ validator: (data) => validate(data) && data.count > minimum });
      event({ validator: (data) => ({captured})[data.key] });
      event({ filter: (data, ctx) => ctx.deps.some((item) => item.data[dynamic] > outer) });
    `);
    expect(result.callbacks).toBe(3);
    for (const name of ["validate", "minimum", "captured", "dynamic", "outer"])
      expect(
        result.failures.some((failure) => failure.includes(`'${name}'`)),
        name,
      ).toBe(true);
    expect(result.failures).toHaveLength(5);
  });
});
