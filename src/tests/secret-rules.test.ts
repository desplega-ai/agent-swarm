import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { anchorAlternation, convertGoRegex } from "../../scripts/gen-secret-rules";
import { GITLEAKS_RULES } from "../utils/secret-rules.generated";
import { scrubSecrets } from "../utils/secret-scrubber";
import { buildNegatives, buildPositives } from "./fixtures/secret-corpus";
import { randomToken } from "./synthetic-secret-helpers";

describe("convertGoRegex", () => {
  test("turns a leading (?i) into the i flag", () => {
    expect(convertGoRegex("(?i)abc")).toEqual({ source: "abc", flags: "i" });
  });
});

describe("anchorAlternation", () => {
  test("every generated allowlist regex is already anchored as a whole", () => {
    const sources = [
      ...GITLEAKS_RULES.globalAllowlist.regexes,
      ...GITLEAKS_RULES.rules.flatMap((r) => (r.allowlists ?? []).flatMap((l) => l.regexes)),
    ];
    expect(sources.length).toBeGreaterThan(10);
    for (const re of sources) expect(anchorAlternation(re)).toEqual(re);
  });
});

describe("generated gitleaks rules", () => {
  test("every rule compiles under Bun and has a keyword", () => {
    expect(GITLEAKS_RULES.rules.length).toBeGreaterThan(200);
    for (const rule of GITLEAKS_RULES.rules) {
      expect(() => new RegExp(rule.source, `${rule.flags}gd`), rule.id).not.toThrow();
      expect(rule.keywords.length, rule.id).toBeGreaterThan(0);
    }
  });

  // ReDoS bound: the rules were written for RE2 (linear time); JS backtracks.
  // Timing-sensitive on a shared CI runner, so retry absorbs a noisy-neighbour
  // spike; a real catastrophic pattern takes seconds and fails every attempt.
  test(
    "each rule finishes a 100 KB adversarial input in under 50 ms",
    () => {
      const SIZE = 100_000;
      const fill = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
      const slow: string[] = [];
      for (const rule of GITLEAKS_RULES.rules) {
        const re = new RegExp(rule.source, `${rule.flags}gd`);
        const kw = rule.keywords[0] as string;
        const inputs = [
          fill("a"),
          fill(kw),
          fill(`${kw} = `),
          fill(`${kw}_key = "${"a1B2".repeat(4)}`),
          fill(`${kw}${"aB3-".repeat(30)}\n`),
          fill(`${kw}.${"a".repeat(60)}.`),
          fill(`${kw}:${"9".repeat(12)}:`),
          fill(`${kw}${"=".repeat(20)} `),
        ];
        for (const input of inputs) {
          const start = performance.now();
          re.lastIndex = 0;
          for (let m = re.exec(input); m !== null; m = re.exec(input)) {
            if (m[0].length === 0) re.lastIndex++;
          }
          const ms = performance.now() - start;
          if (ms >= 50) slow.push(`${rule.id}: ${ms.toFixed(1)} ms on ${input.slice(0, 24)}…`);
        }
      }
      expect(slow).toEqual([]);
    },
    { retry: 2, timeout: 60_000 },
  );
});

describe("secret corpus", () => {
  const positives = buildPositives();

  test.each(positives.map((p) => [p.name, p] as const))("redacts %s", (_name, p) => {
    const out = scrubSecrets(p.text);
    expect(out).not.toContain(p.secret);
    expect(out).toContain("[REDACTED:");
    if (p.gitleaksRule) expect(out).toContain(`[REDACTED:gitleaks:${p.gitleaksRule}]`);
    // Context around the secret survives, and a second scrub is a no-op.
    expect(out.length).toBeGreaterThan(0);
    expect(scrubSecrets(out)).toBe(out);
  });

  test("redacts two secrets that share one delimiter", () => {
    // azure-ad-client-secret consumes a delimiter on each side, so `a b`
    // shares one space between the two matches.
    const azure = () =>
      [randomBytes(3).toString("hex").slice(0, 3), "7Q", "~", randomToken(31)].join("");
    const pairs: [string, string][] = [[azure(), azure()]];
    // The same check for every bare-secret positive (no custom context).
    const again = new Map(buildPositives().map((p) => [p.name, p]));
    for (const p of positives) {
      const q = again.get(p.name);
      if (q && p.text === `the response included ${p.secret} in its body`) {
        pairs.push([p.secret, q.secret]);
      }
    }
    for (const [a, b] of pairs) {
      for (const sep of [" ", "\n", "\t"]) {
        const out = scrubSecrets(`${a}${sep}${b}`);
        expect(out, `${a.slice(0, 6)}… ${JSON.stringify(sep)}`).not.toContain(a);
        expect(out, `${b.slice(0, 6)}… ${JSON.stringify(sep)}`).not.toContain(b);
        expect(out).toMatch(new RegExp(`^\\[REDACTED:[^\\]]+\\]${sep}\\[REDACTED:[^\\]]+\\]$`));
      }
    }
  });

  test("redacts a secret that contains true, false or null", () => {
    // The global allowlist was `^true|false|null$`: it allowed any secret
    // containing "false", starting with "true" or ending with "null".
    const lowerAlnum = (len: number) =>
      randomToken(len * 2)
        .toLowerCase()
        .slice(0, len);
    const words = ["true", "FALsE", "nULL", "True", "false", "Null"];
    const cases: { text: string; secret: string; rule: string }[] = [];
    for (const word of words) {
      // The vault secret starts with `hvs.`, so the word goes mid and end.
      for (const at of [31, 96 - word.length]) {
        const tail = randomToken(96);
        const secret = ["hvs", ".", tail.slice(0, at), word, tail.slice(at + word.length)].join("");
        cases.push({ text: `token ${secret} end`, secret, rule: "vault-service-token" });
      }
      for (const at of [0, 14, 32 - word.length]) {
        const body = lowerAlnum(32);
        const secret = [body.slice(0, at), word, body.slice(at + word.length)].join("");
        cases.push({ text: `droneci: ${secret}`, secret, rule: "droneci-access-token" });
      }
    }
    for (const { text, secret, rule } of cases) {
      const out = scrubSecrets(text);
      expect(out, `${rule} ${secret.slice(0, 8)}…`).not.toContain(secret);
      expect(out).toContain(`[REDACTED:gitleaks:${rule}]`);
    }
  });

  test("a vendor secret wins over a structural rule matching inside it", () => {
    // A Heroku v2 key (`HRKU-AA` + 58 URL-safe chars) whose tail embeds
    // `-sk-` + 20 alnum: pass 2's sk_key matched the tail first, and pass 5
    // then missed the key, leaving its prefix in the output.
    const heroku = () => ["HRKU", "-AA", randomToken(14), "-sk-", randomToken(40)].join("");
    const bareSk = ["sk", randomToken(32)].join("-");
    const a = heroku();
    const b = heroku();
    expect(a.length).toBe(65);
    expect(scrubSecrets(`the response included ${a} in its body`)).toBe(
      "the response included [REDACTED:gitleaks:heroku-api-key-v2] in its body",
    );
    // Two covered keys and an uncovered sk- key in one text keep their own labels.
    expect(scrubSecrets(`${a} ${bareSk}\n${b}`)).toBe(
      "[REDACTED:gitleaks:heroku-api-key-v2] [REDACTED:sk_key]\n[REDACTED:gitleaks:heroku-api-key-v2]",
    );
  });

  test("redacts a positive followed by punctuation or a URL delimiter", () => {
    // gitleaks ends most rules on a quote, whitespace or `;`. Prose, CSV and
    // URLs put `.`, `,`, `)`, `/` or `&` there, which left 149 rules blind.
    const delimiters = [".", ",", ":", ")", "]", "}", ">", "|", "/", "&", "?", "#"];
    const misses: string[] = [];
    for (const p of positives) {
      if (p.text !== `the response included ${p.secret} in its body`) continue;
      const texts = [
        ...delimiters.map((d) => `key ${p.secret}${d} next`),
        `GET /x?q=${p.secret}&page=2`,
        `id,${p.secret},2026`,
        `(${p.secret})`,
      ];
      for (const text of texts) {
        if (scrubSecrets(text).includes(p.secret)) {
          misses.push(`${p.name}: ${text.replace(p.secret, "<secret>")}`);
        }
      }
    }
    expect(misses).toEqual([]);
  });

  test("leaves every negative untouched", () => {
    const changed = buildNegatives().filter((text) => scrubSecrets(text) !== text);
    expect(changed).toEqual([]);
  });

  test("a rule's allowlist claims a match, and only that match", () => {
    // vault-service-token allowlists legacy `s.` + 24 letters (no digits).
    const lettersOnly = `vault said s.${"AbCdEfGhIjKlMnOpQrStUvWx"} ok`;
    expect(scrubSecrets(lettersOnly)).toBe(lettersOnly);
    const withDigit = ["s", `${randomToken(23)}7`].join(".");
    expect(scrubSecrets(`vault said ${withDigit} ok`)).toBe(
      "vault said [REDACTED:gitleaks:vault-service-token] ok",
    );
  });
});
