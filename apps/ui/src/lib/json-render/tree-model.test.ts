import { describe, expect, test } from "bun:test";
import {
  flattenVisible,
  TREE_MAX_DEPTH,
  TREE_MAX_ROWS,
  type TreeNode,
  type TreeRowModel,
} from "./tree-model";

const none = new Set<string>();
const keysOf = (rows: TreeRowModel[]) => rows.map((row) => row.key);
/** The rows of a walk, for the tests that are about order and shape rather than the caps. */
const visible = (
  keys: readonly string[],
  nodes: Record<string, TreeNode>,
  collapsed: ReadonlySet<string> = none,
) => flattenVisible(keys, nodes, collapsed).rows;

describe("flattenVisible", () => {
  test("a cycle terminates: the repeated key is listed once more, not descended into", () => {
    const cyclic: Record<string, TreeNode> = {
      a: { type: "Stack", children: ["b"] },
      b: { type: "Stack", children: ["a"] },
    };
    const rows = visible(["a"], cyclic, none);
    expect(keysOf(rows)).toEqual(["a", "b", "a"]);
    expect(rows[2]?.hasChildren).toBe(false);
    expect(keysOf(visible(["a"], { a: { type: "Stack", children: ["a"] } }, none))).toEqual([
      "a",
      "a",
    ]);
  });
});

describe("flattenVisible caps", () => {
  /**
   * `levels` layers of two keys, each pointing at both keys of the next layer:
   * 2^levels root-to-leaf paths described by 2 * levels elements.
   */
  function layeredDag(levels: number) {
    const dag: Record<string, TreeNode> = {};
    for (let i = 0; i < levels; i++) {
      const children = i + 1 < levels ? [`L${i + 1}a`, `L${i + 1}b`] : undefined;
      dag[`L${i}a`] = { type: "Stack", children };
      dag[`L${i}b`] = { type: "Stack", children };
    }
    return { root: ["L0a", "L0b"], elements: dag };
  }

  function chain(length: number) {
    const line: Record<string, TreeNode> = {};
    for (let i = 0; i < length; i++) {
      line[`n${i}`] = { type: "Stack", children: i + 1 < length ? [`n${i + 1}`] : undefined };
    }
    return { root: ["n0"], elements: line };
  }

  function wide(count: number) {
    const root = Array.from({ length: count }, (_, i) => `k${i}`);
    const leaves: Record<string, TreeNode> = {};
    for (const key of root) leaves[key] = { type: "Text" };
    return { root, elements: leaves };
  }

  const walk = (doc: { root: string[]; elements: Record<string, TreeNode> }) =>
    flattenVisible(doc.root, doc.elements, none);
  const cappedKeys = (rows: TreeRowModel[]) =>
    rows.filter((row) => row.capped).map((row) => row.key);

  test("a layered shared-subtree DAG is cut at TREE_MAX_ROWS rows", () => {
    const { rows, truncated } = walk(layeredDag(40));
    expect(rows.length).toBe(TREE_MAX_ROWS);
    expect(truncated).toBe(true);
  });

  test("the row cap is exact: TREE_MAX_ROWS rows pass, one more is cut", () => {
    const exact = walk(wide(TREE_MAX_ROWS));
    expect(exact.rows.length).toBe(TREE_MAX_ROWS);
    expect(exact.truncated).toBe(false);

    const over = walk(wide(TREE_MAX_ROWS + 1));
    expect(over.rows.length).toBe(TREE_MAX_ROWS);
    expect(over.truncated).toBe(true);
  });

  test("a 50,000-element chain does not overflow the stack: its last row is capped, not truncated", () => {
    const { rows, truncated } = walk(chain(50_000));
    expect(truncated).toBe(false);
    expect(rows.length).toBe(TREE_MAX_DEPTH + 1);
    expect(rows.at(-1)).toMatchObject({
      key: `n${TREE_MAX_DEPTH}`,
      depth: TREE_MAX_DEPTH,
      hasChildren: true,
      expanded: false,
      capped: true,
    });
    expect(cappedKeys(rows)).toEqual([`n${TREE_MAX_DEPTH}`]);
  });
});
