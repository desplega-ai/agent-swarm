import { describe, expect, test } from "bun:test";
import {
  parseSessionSearch,
  resolveSessionSearch,
  type SearchGroup,
  type SearchPerson,
} from "./session-search";

const PEOPLE: SearchPerson[] = [
  { id: "u-alex", name: "Alex Demo" },
  { id: "u-lena", name: "Lena Park" },
  { id: "u-marco", name: "Marco Rossi" },
];
const GROUPS: SearchGroup[] = [
  { key: "shared/northwind/", label: "northwind" },
  { key: "shared/northwind/pricing/", label: "northwind › pricing" },
  { key: "shared/infra/", label: "infra" },
  { key: "personal/u-lena/notes/", label: "Lena Park › notes" },
];
const resolve = (text: string) =>
  resolveSessionSearch(parseSessionSearch(text), { people: PEOPLE, groups: GROUPS });

describe("parseSessionSearch", () => {
  test("splits free words from tokens", () => {
    const parsed = parseSessionSearch("  price feed with:Lena in:pricing is:unread ");
    expect(parsed.words).toEqual(["price", "feed"]);
    expect(parsed.with).toEqual(["lena"]);
    expect(parsed.in).toEqual(["pricing"]);
    expect(parsed.is).toEqual(["unread"]);
    expect(parsed.empty).toBe(false);
  });
});

describe("resolveSessionSearch", () => {
  test("free text goes to q", () => {
    expect(resolve("price feed")).toEqual({ ok: true, params: { q: "price feed" } });
  });

  test("with: resolves a name to a user id, by any word of the name", () => {
    expect(resolve("with:lena")).toEqual({ ok: true, params: { withUserId: "u-lena" } });
    expect(resolve("with:rossi")).toEqual({ ok: true, params: { withUserId: "u-marco" } });
    expect(resolve("with:nobody")).toEqual({
      ok: false,
      message: "No person matches with:nobody.",
    });
  });

  test("in: takes the exact group name first, the parent over a deeper path", () => {
    expect(resolve("in:pricing")).toEqual({
      ok: true,
      params: { keyPrefix: "shared/northwind/pricing/" },
    });
    expect(resolve("in:northwind")).toEqual({
      ok: true,
      params: { keyPrefix: "shared/northwind/" },
    });
    expect(resolve("in:pric")).toEqual({
      ok: true,
      params: { keyPrefix: "shared/northwind/pricing/" },
    });
    expect(resolve("in:notes")).toEqual({
      ok: true,
      params: { keyPrefix: "personal/u-lena/notes/" },
    });
    expect(resolve("in:legal")).toEqual({ ok: false, message: "No group matches in:legal." });
  });

  test("is: maps to the triage and status filters", () => {
    expect(resolve("is:unread")).toEqual({ ok: true, params: { triage: "unread" } });
    expect(resolve("is:later")).toEqual({ ok: true, params: { triage: "later" } });
    expect(resolve("is:done")).toEqual({ ok: true, params: { triage: "done" } });
    expect(resolve("is:running")).toEqual({ ok: true, params: { status: "running" } });
    expect(resolve("is:needs")).toEqual({ ok: true, params: { status: "needs" } });
    expect(resolve("is:needs is:running")).toMatchObject({ ok: false });
    expect(resolve("with:alex is:unread is:running")).toEqual({
      ok: true,
      params: { withUserId: "u-alex", triage: "unread", status: "running" },
    });
  });
});
