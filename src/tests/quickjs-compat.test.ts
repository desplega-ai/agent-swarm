import { describe, expect, test } from "bun:test";
import { checkQuickJSCompat, type QuickJSCompatRule } from "../scripts-runtime/quickjs-compat";

const wrap = (body: string) => `export default async (args, ctx) => {\n${body}\n};`;

// One positive (flagged) and one negative (clean, but close) fixture per rule or `name`.
const FIXTURES: Array<{
  rule: QuickJSCompatRule;
  name?: string;
  flagged: string;
  clean: string;
}> = [
  {
    rule: "bunGlobal",
    flagged: wrap("return Bun.hash('x');"),
    clean: wrap("const Bun = { hash: (s) => s }; return typeof globalThis.Bun;"),
  },
  {
    rule: "process",
    flagged: wrap("return process.env.HOME;"),
    clean: wrap("const config = { process: 1 }; return config.process + args.process;"),
  },
  {
    rule: "fsStdlib",
    flagged: wrap("return ctx.stdlib.glob('*.ts');"),
    clean: wrap("return ctx.stdlib.fetchJson('https://example.com');"),
  },
  {
    rule: "require",
    flagged: wrap("const fs = require('fs'); return fs;"),
    clean: wrap("const require = (name) => name; return require('fs');"),
  },
  {
    rule: "unsupportedGlobal",
    flagged: wrap("return Buffer.from('aGk=', 'base64').toString();"),
    clean: wrap("const bytes: Buffer | null = null; return { Buffer: bytes };"),
  },
  {
    rule: "unsupportedGlobal",
    name: "Intl member",
    flagged: wrap("return new Intl.RelativeTimeFormat('en').format(-1, 'day');"),
    clean: wrap(
      "const options: Intl.PluralRulesOptions | null = null; return [options, typeof Intl.PluralRules, new Intl.NumberFormat('en').format(1), Intl.DateTimeFormat('en').format(0)];",
    ),
  },
  {
    rule: "unsupportedGlobal",
    name: "destructured Intl member",
    flagged: wrap("const { PluralRules } = Intl; return new PluralRules('en').select(1);"),
    clean: wrap("const { NumberFormat } = Intl; return new NumberFormat('en').format(1);"),
  },
  {
    rule: "cryptoSubtle",
    flagged: wrap("return crypto.subtle.digest('SHA-1', new Uint8Array());"),
    clean: wrap("return crypto.subtle.digest('SHA-256', new Uint8Array());"),
  },
  {
    rule: "responseBody",
    flagged: wrap("const res = await fetch('https://example.com'); return res.arrayBuffer();"),
    clean: wrap("const res = await fetch('https://example.com'); return res.text();"),
  },
  {
    rule: "localeFormat",
    flagged: wrap("return new Date().toLocaleString('en-GB', { timeZone: 'Europe/Madrid' });"),
    clean: wrap("return new Date().toISOString();"),
  },
  {
    rule: "hostCredential",
    flagged: wrap("return ctx.stdlib.Redacted.value(ctx.swarm.config.apiKey);"),
    clean: wrap("return ctx.stdlib.Redacted.value(ctx.swarm.config.agentId);"),
  },
  {
    rule: "privateHost",
    flagged: wrap("return ctx.stdlib.fetchJson('http://intranet:8080/status');"),
    clean: wrap("return ctx.stdlib.fetchJson('https://api.example.com/status');"),
  },
];

describe("checkQuickJSCompat", () => {
  for (const { rule, name = rule, flagged, clean } of FIXTURES) {
    test(`${name}: flags the positive fixture`, () => {
      const report = checkQuickJSCompat(flagged);
      expect(report.compatible).toBe(false);
      expect(report.findings.map((finding) => finding.rule)).toContain(rule);
    });

    test(`${name}: passes the negative fixture`, () => {
      expect(checkQuickJSCompat(clean)).toEqual({ compatible: true, findings: [] });
    });
  }

  test("workspaceRw: flags the fsMode, not the source", () => {
    const source = wrap("return 'workspace-rw';");
    expect(checkQuickJSCompat(source, { fsMode: "workspace-rw" }).findings).toEqual([
      { rule: "workspaceRw", message: "fsMode workspace-rw is not available under quickjs" },
    ]);
    expect(checkQuickJSCompat(source, { fsMode: "none" }).compatible).toBe(true);
  });
});
