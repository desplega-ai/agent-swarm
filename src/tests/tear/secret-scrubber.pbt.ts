// Property tests for the secret scrubber (src/utils/secret-scrubber.ts) and the
// download Content-Disposition builder.
// Run: bun test ./src/tests/tear/secret-scrubber.pbt.ts
import { afterEach, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { attachmentContentDisposition } from "../../utils/content-disposition";
import {
  clearVolatileSecretsForTesting,
  registerVolatileSecret,
  scrubSecrets,
} from "../../utils/secret-scrubber";

afterEach(() => clearVolatileSecretsForTesting());

// Secrets are digits only; filler and marker names hold no digits, so any digit
// left in the output is a leaked piece of a registered secret.
const secret = gen.stringOf(gen.constantFrom("1", "2", "3"), { minLength: 12, maxLength: 16 });
// Either unrelated secrets, or a family where each is a prefix of the next (pool values).
const secrets = gen.oneOf([
  gen.array(secret, { minLength: 1, maxLength: 3 }),
  gen
    .tuple(
      gen.stringOf(gen.constantFrom("1", "2", "3"), { minLength: 16, maxLength: 16 }),
      gen.array(gen.int({ min: 12, max: 16 }), { minLength: 1, maxLength: 3 }),
    )
    .map(([base, lens]) => [...new Set(lens)].map((n) => base.slice(0, n))),
]);
const filler = gen.stringOf(gen.constantFrom("a", " ", "-", "\n", "=", '"'), { maxLength: 4 });

propTest(
  "a registered secret leaves no character behind, alone or next to another secret",
  property(
    secrets,
    gen.array(gen.tuple(filler, gen.int({ min: 0, max: 2 })), { minLength: 1, maxLength: 4 }),
    (secrets, pieces) => {
      clearVolatileSecretsForTesting(); // each case starts clean; afterEach runs once per propTest
      for (const [i, v] of secrets.entries()) registerVolatileSecret(v, `tear_${"abc"[i]}`);
      const text = pieces.map(([f, i]) => f + secrets[i % secrets.length]).join("");
      const out = scrubSecrets(text);
      expect(/[0-9]/.test(out), `leak: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`).toBe(
        false,
      );
    },
  ),
);

propTest(
  "scrubSecrets is idempotent",
  property(
    gen.array(secret, { minLength: 1, maxLength: 2 }),
    gen.string({ maxLength: 40 }),
    (secrets, s) => {
      clearVolatileSecretsForTesting();
      for (const [i, v] of secrets.entries()) registerVolatileSecret(v, `tear_${"ab"[i]}`);
      const once = scrubSecrets(s + secrets.join(" "));
      expect(scrubSecrets(once)).toBe(once);
    },
  ),
);

propTest(
  "attachmentContentDisposition never throws and yields a Latin-1 header without CR/LF",
  // Well-formed strings only: a lone surrogate throws in encodeURIComponent, but every
  // stored attachment name went through the DB, which replaces lone surrogates with U+FFFD.
  property(gen.string({ maxLength: 8 }), (name) => {
    const header = attachmentContentDisposition(name);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL and non-Latin-1 are exactly what the header must not hold
    expect(/[\r\n\0]|[^\x00-\xff]/.test(header)).toBe(false);
    expect(() => new Headers({ "content-disposition": header })).not.toThrow();
  }),
);
