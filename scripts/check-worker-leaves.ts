// The last Docker stage is the default target for a build without --target.
export function checkWorkerLeaves(dockerfile: string): void {
  const stages = new Map<string, string[]>();
  let stage = "";
  for (const raw of dockerfile.replace(/\\\r?\n[ \t]*/g, " ").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^FROM\s/i.test(line)) {
      stage = /\sAS\s+(\S+)$/i.exec(line)?.[1]?.toLowerCase() ?? "";
      stages.set(stage, []);
    } else if (/^COPY\s/i.test(line)) {
      stages.get(stage)?.push(line);
    }
  }
  if (stage !== "worker-full") throw new Error("Keep worker-full as the default build target.");
  const slim = stages.get("worker-slim");
  const full = stages.get("worker-full");
  if (!slim?.length || slim.join("\n") !== full?.join("\n")) {
    throw new Error(
      "The worker-slim and worker-full stages must copy the same artifacts in the same order.",
    );
  }
}

if (import.meta.main) {
  checkWorkerLeaves(await Bun.file("Dockerfile.worker").text());
}
