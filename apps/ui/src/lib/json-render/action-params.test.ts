import { describe, expect, test } from "bun:test";
import { resolveScopedParams } from "./action-params";

describe("$chain sentinel", () => {
  test("drops a parentTaskId whose chain key is present and null", () => {
    const params = resolveScopedParams(
      { name: "ask", input: { $form: "" }, parentTaskId: { $chain: "leafTaskId" } },
      { form: { message: "hi" }, chain: { leafTaskId: null, newTaskId: null } },
    );
    expect(params).toEqual({ name: "ask", input: { message: "hi" } });
    expect(Object.hasOwn(params, "parentTaskId")).toBe(false);
  });

  test("keeps the parentTaskId sentinel when the key is missing from a present chain", () => {
    const params = resolveScopedParams(
      { name: "ask", parentTaskId: { $chain: "leafTaskid" } },
      { chain: { leafTaskId: null, newTaskId: null } },
    );
    expect(params).toEqual({ name: "ask", parentTaskId: { $chain: "leafTaskid" } });
  });

  test("Table dispatch resolves $row but leaves an unbound parentTaskId visible", () => {
    const params = resolveScopedParams(
      { name: "ask", input: { $row: "" }, parentTaskId: { $chain: "leafTaskId" } },
      { row: { id: "r1" }, rowIndex: 0 },
    );
    expect(params).toEqual({
      name: "ask",
      input: { id: "r1" },
      parentTaskId: { $chain: "leafTaskId" },
    });
  });

  test("a dispatch scope that carries chain resolves parentTaskId to the leaf", () => {
    const params = resolveScopedParams(
      { name: "ask", input: { $row: "" }, parentTaskId: { $chain: "leafTaskId" } },
      { row: { id: "r1" }, chain: { leafTaskId: "task-1" } },
    );
    expect(params).toEqual({ name: "ask", input: { id: "r1" }, parentTaskId: "task-1" });
  });
});
