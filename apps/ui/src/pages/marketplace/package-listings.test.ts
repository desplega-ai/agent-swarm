import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import catalog from "../../../../../src/extensions/catalog.generated.json";
import { PACKAGE_LISTINGS } from "./package-listings";

const media = resolve(import.meta.dir, "../../../public/marketplace");

/**
 * The listings are written by hand until the catalog route returns them. A page shows the
 * permissions of a listing only when the versions match, so a listing of an old version hides
 * them.
 */
test("each built-in extension has a listing of its version, an icon and a cover", () => {
  const versions = Object.fromEntries(
    Object.entries(catalog).map(([name, entry]) => [name, entry.manifest.version]),
  );
  expect(
    Object.fromEntries(
      Object.entries(PACKAGE_LISTINGS).map(([name, listing]) => [name, listing.version]),
    ),
  ).toEqual(versions);
  for (const name of Object.keys(PACKAGE_LISTINGS)) {
    expect(existsSync(`${media}/icons/${name}.webp`)).toBe(true);
    expect(existsSync(`${media}/covers/${name}.webp`)).toBe(true);
  }
});
