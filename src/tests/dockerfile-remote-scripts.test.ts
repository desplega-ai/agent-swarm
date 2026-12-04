import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * No Dockerfile RUN may pipe a downloaded script straight into a shell
 * (`curl ... | bash`, `wget -O- ... | sh`). The script bytes are never pinned, so the
 * build runs whatever the origin serves that day, as root. Take the tool from a
 * pinned image with `COPY --from=<stage>`, or download a file and check its digest
 * (see dockerfile-download-digests.test.ts) before it is used.
 */

const ROOT = join(import.meta.dir, "../..");
const DOCKERFILES = [
  "Dockerfile",
  "Dockerfile.worker",
  "Dockerfile.ui",
  "apps/evals/Dockerfile",
  "kinoko/images/postgres/Dockerfile",
  "kinoko/images/swarm/Dockerfile",
];

/**
 * Each RUN instruction with its first line number and its shell text: `\`-continued lines
 * joined, blank and comment lines inside a continuation skipped, heredoc bodies appended
 * on their own lines, leading BuildKit options (`--mount=...`, `--network=...`) dropped,
 * and the exec form `["sh", "-c", "<script>"]` unwrapped to its script.
 */
function runInstructions(dockerfile: string): { line: number; body: string }[] {
  const lines = dockerfile.split("\n");
  const runs: { line: number; body: string }[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const first = lines[i] ?? "";
    if (!/^\s*RUN\s/i.test(first)) continue;
    const line = i + 1;
    let body = first.trim().replace(/^RUN\s+/i, "");
    while (body.endsWith("\\") && i + 1 < lines.length) {
      i += 1;
      const next = (lines[i] ?? "").trim();
      if (next === "" || next.startsWith("#")) continue;
      body = `${body.slice(0, -1)} ${next}`;
    }
    for (const delimiter of heredocDelimiters(body)) {
      while (i + 1 < lines.length) {
        i += 1;
        const next = lines[i] ?? "";
        if (next.trim() === delimiter) break;
        body += `\n${next}`;
      }
    }
    body = body.replace(/^(?:--\S+\s+)*/, "");
    const args = execForm(body);
    if (args) {
      body =
        /(?:^|\/)(?:ba|da|z)?sh$/.test(args[0] ?? "") && args[1] === "-c"
          ? (args[2] ?? "")
          : args.join(" ");
    }
    runs.push({ line, body });
  }
  return runs;
}

/**
 * Heredoc delimiters of one RUN line, in order: a `<<` (not `<<<`) outside quotes, then an
 * optional `-` and the word, bare or quoted. A `<<` inside quoted text is not a heredoc.
 */
function heredocDelimiters(text: string): string[] {
  const found: string[] = [];
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"') i += 1;
      continue;
    }
    if (c === "\\") {
      i += 1;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "<" && text[i - 1] !== "<") {
      const heredoc = /^<<(?!<)-?\s*(["']?)(\w+)\1/.exec(text.slice(i));
      if (heredoc) {
        found.push(heredoc[2] ?? "");
        i += heredoc[0].length - 1;
      }
    }
  }
  return found;
}

/** The exec-form argument list, or null for shell form (Docker's rule: a body that is not a JSON array). */
function execForm(body: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

// Optional `sudo`, `env`, `VAR=value` and a path before the command word.
const PREFIX = String.raw`(?:sudo\s+)?(?:(?:\S*/)?env\s+)?(?:\w+=\S*\s+)*(?:\S*/)?`;
const FETCH = new RegExp(`^${PREFIX}(?:curl|wget)\\s`);
const SHELL = new RegExp(`^${PREFIX}(?:ba|da|z)?sh\\b`);
// A downloaded script run without a pipe: `bash -c "$(curl ...)"`, `bash <(curl ...)`.
const SUBSTITUTED = new RegExp(
  `(?:^|[\\s;&|({])${PREFIX}(?:(?:ba|da|z)?sh|source|\\.)\\s[^|;&]*[$<]\\(\\s*${PREFIX}(?:curl|wget)\\s`,
);

/** Strip shell grouping and compound-command words around one pipeline stage. */
function bare(stage: string): string {
  return stage
    .trim()
    .replace(/^(?:[({!]\s*|(?:if|then|else|elif|do|while|until|time|exec)\s+)+/, "")
    .replace(/[\s)}]+$/, "");
}

/** Line numbers of RUN instructions where curl/wget output feeds a shell. */
function pipedToShell(dockerfile: string): number[] {
  return runInstructions(dockerfile)
    .filter(
      ({ body }) =>
        SUBSTITUTED.test(body) ||
        body.split(/&&|\|\||;|\n/).some((command) => {
          const stages = command.split("|").map(bare);
          const fetchAt = stages.findIndex((s) => FETCH.test(s));
          return fetchAt !== -1 && stages.slice(fetchAt + 1).some((s) => SHELL.test(s));
        }),
    )
    .map(({ line }) => line);
}

describe("Dockerfile remote scripts", () => {
  test("the check flags a piped installer and passes a copied or verified tool", () => {
    const piped = [
      "FROM ubuntu:24.04",
      "RUN apt-get update && apt-get install -y curl \\",
      "    && curl -fsSL https://example.invalid/setup.sh | bash - \\",
      "    && apt-get install -y tool",
      'RUN curl -fsSL https://example.invalid/install | TOOL_HOME=/usr/local bash -s "v1"',
      "RUN wget -qO- https://example.invalid/i.sh | sh",
    ].join("\n");
    expect(pipedToShell(piped)).toEqual([2, 5, 6]);

    const safe = [
      "FROM example/tool:1.0 AS builder",
      "FROM ubuntu:24.04",
      "COPY --from=builder /usr/local/bin/tool /usr/local/bin/tool",
      'RUN curl -fsSL "https://example.invalid/t.tgz" -o /tmp/t.tgz \\',
      '    && echo "$T_SHA256  /tmp/t.tgz" | sha256sum -c - \\',
      "    && tar -xzf /tmp/t.tgz",
      "RUN curl -fsSL https://example.invalid/key.asc \\",
      "       | dd of=/usr/share/keyrings/k.gpg",
      "RUN echo ok | bash",
    ].join("\n");
    expect(pipedToShell(safe)).toEqual([]);
  });

  test("the check reads RUN options, shell grouping, heredocs and the exec form", () => {
    const hidden = [
      "FROM ubuntu:24.04",
      "RUN --mount=type=cache,target=/var/cache/apt --network=default curl -fsSL https://example.invalid/a.sh | bash",
      "RUN (curl -fsSL https://example.invalid/b.sh | bash)",
      "RUN { curl -fsSL https://example.invalid/c.sh | sh -s -- -y; }",
      "RUN apt-get update && (cd /tmp && curl -fsSL https://example.invalid/d.sh | bash -)",
      "run curl -fsSL https://example.invalid/e.sh | /usr/bin/env bash",
      "RUN apt-get update \\",
      "    # a comment line does not end the instruction",
      "",
      "    && curl -fsSL https://example.invalid/f.sh | bash",
      "RUN <<EOF",
      "set -e",
      "curl -fsSL https://example.invalid/g.sh | bash",
      "EOF",
      '["/bin/sh", "-c", "curl -fsSL https://example.invalid/never-a-run-line.sh | sh"]',
      'RUN ["/bin/sh", "-c", "curl -fsSL https://example.invalid/h.sh | sh"]',
      'RUN bash -c "$(curl -fsSL https://example.invalid/i.sh)"',
      "RUN bash <(wget -qO- https://example.invalid/j.sh)",
      "RUN if true; then curl -fsSL https://example.invalid/k.sh | bash; fi",
    ].join("\n");
    expect(pipedToShell(hidden)).toEqual([2, 3, 4, 5, 6, 7, 11, 16, 17, 18, 19]);

    const safe = [
      "FROM ubuntu:24.04",
      "RUN --mount=type=cache,target=/root/.cache (cd /tmp && curl -fsSL https://example.invalid/t.tgz -o t.tgz)",
      "RUN [ -f /etc/os-release ] && echo ok | bash",
      'RUN ["curl", "-fsSL", "https://example.invalid/key.asc", "-o", "/tmp/k.asc"]',
      "RUN cat > /tmp/pkg.json <<'EOF'",
      '{ "note": "curl -fsSL https://example.invalid/x.sh is text here, not piped" }',
      "EOF",
      'RUN echo "$(curl -fsSL https://example.invalid/version.txt)" > /tmp/version',
      'RUN tr a b <<<"x" | bash',
    ].join("\n");
    expect(pipedToShell(safe)).toEqual([]);
  });

  test("quoted << text is not a heredoc, so later RUN boundaries hold", () => {
    const quoted = [
      "FROM ubuntu:24.04",
      'RUN echo "write <<EOF to start a heredoc"',
      'RUN echo \'or <<-"END" with tabs\' && echo "a \\"<<X\\" b"',
      "RUN apt-get update",
      "RUN curl -fsSL https://example.invalid/a.sh | bash",
      "RUN cat <<'EOF' > /tmp/note",
      'echo "<<NOT a delimiter"',
      "EOF",
      'RUN tr a b <<<"<<x"',
    ].join("\n");
    expect(runInstructions(quoted).map(({ line }) => line)).toEqual([2, 3, 4, 5, 6, 9]);
    expect(pipedToShell(quoted)).toEqual([5]);

    const safe = quoted.replace("curl -fsSL https://example.invalid/a.sh | bash", "true");
    expect(runInstructions(safe)).toHaveLength(6);
    expect(pipedToShell(safe)).toEqual([]);
  });

  test("no Dockerfile pipes a downloaded script into a shell", async () => {
    const flagged: string[] = [];
    let runs = 0;
    let withOptions = 0;
    const unparsed: string[] = [];
    for (const path of DOCKERFILES) {
      const source = await Bun.file(join(ROOT, path)).text();
      withOptions += source.match(/^RUN\s+--/gim)?.length ?? 0;
      for (const run of runInstructions(source)) {
        runs += 1;
        if (run.body.startsWith("--")) unparsed.push(`${path}:${run.line}`);
      }
      for (const line of pipedToShell(source)) flagged.push(`${path}:${line}`);
    }
    // Controls: the parser reads the real files (the worker alone has dozens of RUNs),
    // including the RUNs that carry BuildKit options, with those options stripped.
    expect(runs).toBeGreaterThan(30);
    expect(withOptions).toBeGreaterThan(0);
    expect(unparsed).toEqual([]);
    expect(flagged).toEqual([]);
  });
});
