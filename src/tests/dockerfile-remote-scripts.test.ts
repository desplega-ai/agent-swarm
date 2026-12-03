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

/** Join `\`-continued lines and return each RUN instruction with its first line number. */
function runInstructions(dockerfile: string): { line: number; body: string }[] {
  const runs: { line: number; body: string }[] = [];
  let current: { line: number; body: string } | null = null;
  dockerfile.split("\n").forEach((raw, index) => {
    const line = raw.trimEnd();
    if (current === null) {
      if (!/^RUN\s/.test(line)) return;
      current = { line: index + 1, body: line.slice(4) };
    } else {
      current.body += ` ${line.trim()}`;
    }
    if (current.body.endsWith("\\")) {
      current.body = current.body.slice(0, -1);
      return;
    }
    runs.push(current);
    current = null;
  });
  if (current !== null) runs.push(current);
  return runs;
}

/** Line numbers of RUN instructions where curl/wget output feeds a shell through a pipe. */
function pipedToShell(dockerfile: string): number[] {
  const shell = /^(?:sudo\s+)?(?:env\s+)?(?:\w+=\S*\s+)*(?:\/usr)?(?:\/bin\/)?(?:ba|da|z)?sh\b/;
  return runInstructions(dockerfile)
    .filter(({ body }) =>
      body.split(/&&|\|\||;/).some((command) => {
        const stages = command.split("|").map((s) => s.trim());
        const fetchAt = stages.findIndex((s) => /^(?:curl|wget)\s/.test(s));
        return fetchAt !== -1 && stages.slice(fetchAt + 1).some((s) => shell.test(s));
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

  test("no Dockerfile pipes a downloaded script into a shell", async () => {
    const flagged: string[] = [];
    let runs = 0;
    for (const path of DOCKERFILES) {
      const source = await Bun.file(join(ROOT, path)).text();
      runs += runInstructions(source).length;
      for (const line of pipedToShell(source)) flagged.push(`${path}:${line}`);
    }
    // Control: the parser reads the real files (the worker alone has dozens of RUNs).
    expect(runs).toBeGreaterThan(30);
    expect(flagged).toEqual([]);
  });
});
