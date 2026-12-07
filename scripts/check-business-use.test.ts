import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

  test("resolves named callbacks and namespace imports without treating sibling scopes as locals", () => {
    const result = inspect(`
      import * as business from "@/utils/business-use";
      function validate(data: Payload) { return data.valid; }
      const filter = (data, ctx) => ctx.deps.length > 0;
      business.ensure({ validator: validate, filter });
      event({ validator: (data) => {
        if (data.ok) { const minimum = 1; return data.count > minimum; }
        return data.count > minimum;
      }});
    `);
    expect(result.callbacks).toBe(3);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("'minimum'");
  });

  test("rejects captured bindings that shadow standard globals, and accepts callback-local shadows", () => {
    const result = inspect(`
      const Math = { max: (value) => value }, JSON = { parse: (value) => value };
      event({ validator: (data) => Math.max(data.count) > 0 && JSON.parse(data.text).ok });
      event({ filter: (data) => { const Math = data.math; return Math.max(data.count) > 0; } });
    `);
    expect(result.callbacks).toBe(2);
    expect(result.failures).toHaveLength(2);
    expect(result.failures.some((failure) => failure.includes("'Math'"))).toBe(true);
    expect(result.failures.some((failure) => failure.includes("'JSON'"))).toBe(true);
  });

  test("rejects receivers and lexical arguments, and fails closed on hidden callback shapes", () => {
    const result = inspect(`
      event({ validator: (data) => this.limit > data.count });
      event({ validator: (data) => arguments[0] === data });
      event({ ...options });
      event(options);
      event({ validator: importedCallback });
    `);
    expect(result.failures).toHaveLength(5);
  });

  test("the real scheduler callbacks pass, and a captured scheduling constant fails", () => {
    const file = "src/scheduler/scheduler.ts";
    const original = readFileSync(join(import.meta.dir, "..", file), "utf8");
    expect(checkBusinessUse({ [file]: original })).toEqual({ failures: [], callbacks: 2 });
    const mutated = original.replaceAll('.includes("scheduling")', ".includes(requiredCapability)");
    expect(mutated).not.toBe(original);
    const result = checkBusinessUse({
      [file]: `const requiredCapability = "scheduling";\n${mutated}`,
    });
    expect(result.callbacks).toBe(2);
    expect(result.failures).toHaveLength(2);
    expect(result.failures.every((failure) => failure.includes("'requiredCapability'"))).toBe(true);
  });
});
