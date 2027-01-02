import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

/**
 * docker-entrypoint.sh starts as root with the image's HOME=/home/worker, which the
 * worker owns. The root part must not load per-user tool config from there, and what
 * belongs in the worker's home must still land there. The compose and Helm wrappers run
 * before the script, on the image PATH, so they name each command by its full path.
 */
const entrypoint = readFileSync("docker-entrypoint.sh", "utf8");
const head = entrypoint.slice(0, entrypoint.indexOf("# ─── API readiness gate"));
// biome-ignore lint/suspicious/noTemplateCurlyInString: shell text from the entrypoint
const fetchAt = entrypoint.indexOf('    if curl -s -f -H "Authorization: Bearer ${API_KEY}"');
const fetchBlock = entrypoint.slice(fetchAt, entrypoint.indexOf("; then", fetchAt));
const BODY = '{"configs":[]}';

let root = "";
let server: ReturnType<typeof Bun.serve>;
let hits = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "entrypoint-home-")));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      hits++;
      return new Response(BODY);
    },
  });
});
afterAll(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function writeStubs(dir: string, stubs: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
}

/** The script head, then the real config fetch, with a curl config in the inherited HOME. */
async function bootFetch(name: string, opts: { curlrc: boolean; block?: string }) {
  const dir = join(root, name);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const target = join(dir, "target");
  const config = join(dir, "swarm_config.json");
  if (opts.curlrc) {
    writeFileSync(join(home, "marker.txt"), "marker");
    writeFileSync(
      join(home, ".curlrc"),
      `url = "file://${join(home, "marker.txt")}"\noutput = "${target}"\n`,
    );
  }
  const block = (opts.block ?? fetchBlock).replaceAll("/tmp/swarm_config.json", config);
  const before = hits;
  const result = await runChild(
    ["bash", "-c", `${head}\n${block}; then echo fetched; else echo failed; fi`],
    {
      cwd: dir,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        API_KEY: "dummy",
        AGENT_ID: "dummy-agent",
        MCP_BASE_URL: `http://127.0.0.1:${server.port}`,
      },
      timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS,
    },
  );
  return {
    stdout: result.stdout,
    hits: hits - before,
    config: existsSync(config) ? readFileSync(config, "utf8") : null,
    usedCurlrc: existsSync(target),
  };
}

describe("docker-entrypoint.sh root HOME", () => {
  test("control: the extracted fetch is the real one and reaches the stub", async () => {
    expect(fetchAt).toBeGreaterThan(head.length);
    expect(fetchBlock).toContain("/api/config/resolved");
    const run = await bootFetch("clean", { curlrc: false });
    expect(run).toEqual({ stdout: "fetched\n", hits: 1, config: BODY, usedCurlrc: false });
  });

  test("control: curl reads the config file when HOME points at it", async () => {
    const run = await bootFetch("inherited", {
      curlrc: true,
      block: fetchBlock.replace("if curl", `if HOME="${join(root, "inherited", "home")}" curl`),
    });
    expect(run.usedCurlrc).toBe(true);
  });

  test("root curl does not read ~/.curlrc from the inherited HOME", async () => {
    const run = await bootFetch("curlrc", { curlrc: true });
    expect(run).toEqual({ stdout: "fetched\n", hits: 1, config: BODY, usedCurlrc: false });
  });

  test("git, gh and glab settings land in the worker's home, not in root's", async () => {
    const dir = join(root, "vcs");
    const rootHome = join(dir, "root");
    const workerHome = join(dir, "worker");
    const log = join(dir, "homes.log");
    mkdirSync(rootHome, { recursive: true });
    mkdirSync(workerHome, { recursive: true });
    writeStubs(join(dir, "bin"), {
      // The real gosu also sets HOME to the target user's home.
      gosu: `shift\nHOME="${workerHome}" exec "$@"`,
      gh: `echo "gh $* HOME=$HOME" >> "${log}"`,
      glab: `echo "glab $* HOME=$HOME" >> "${log}"`,
      az: "exit 0",
    });
    const start = entrypoint.indexOf('echo "=== GitHub Authentication ==="');
    const end = entrypoint.indexOf("# ---- Auto-clone registered repos ----");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const result = await runChild(["bash", "-c", `set -e\n${entrypoint.slice(start, end)}`], {
      env: {
        PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
        HOME: rootHome,
        GIT_CONFIG_NOSYSTEM: "1",
        GH_WRAPPER_LINK: join(dir, "gh-link"),
        SWARM_GITHUB_TOKEN_BIN: join(dir, "absent"),
        GITHUB_TOKEN: "dummy",
        GITLAB_TOKEN: "dummy",
        AZURE_DEVOPS_TOKEN: "dummy",
        BITBUCKET_TOKEN: "dummy",
      },
      timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS,
    });
    expectChildOk(result, "VCS auth blocks");
    expect(existsSync(join(rootHome, ".gitconfig"))).toBe(false);
    const gitconfig = readFileSync(join(workerHome, ".gitconfig"), "utf8");
    for (const host of ["gitlab.com", "dev.azure.com", "bitbucket.org"]) {
      expect(gitconfig).toContain(`[credential "https://${host}"]`);
    }
    expect(gitconfig).toContain("name = Worker Agent");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      `gh auth setup-git HOME=${workerHome}`,
      `glab auth login --hostname gitlab.com --stdin HOME=${workerHome}`,
    ]);
  });

  test("complex skills install as the worker", () => {
    const installs = entrypoint.split("\n").filter((line) => /\bnpx\s+skills\s+add\b/.test(line));
    expect(installs).toHaveLength(1);
    expect(installs[0]?.trim()).toStartWith("gosu worker npx skills add ");
  });
});

describe("container wrappers that run before docker-entrypoint.sh", () => {
  const wrappers = {
    // Compose escapes `$` as `$$`.
    "docker-compose.example.yml": (text: string) => text.replaceAll("$$", "$"),
    "charts/agent-swarm/templates/pool-statefulset.yaml": (text: string) => text,
  };

  /** The wrapper with the image PATH order: a user-writable directory first. */
  async function runWrapper(file: string, name: string, storedId?: string) {
    const text = readFileSync(file, "utf8");
    const start = text.indexOf('ID_FILE="/workspace/personal/.agent-id"');
    const end = text.indexOf("exec /docker-entrypoint.sh", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const dir = join(root, name);
    const used = join(dir, "used");
    const idFile = join(dir, ".agent-id");
    const stub = `echo "$0" >> "${used}"`;
    writeStubs(join(dir, "bin"), { cat: stub, hostname: stub });
    if (storedId) writeFileSync(idFile, `${storedId}\n`);
    const script = wrappers[file as keyof typeof wrappers](text.slice(start, end)).replace(
      "/workspace/personal/.agent-id",
      idFile,
    );
    const env = { PATH: `${join(dir, "bin")}:/usr/bin:/bin` };
    const lookup = await runChild(["/bin/sh", "-c", "command -v cat hostname"], { env });
    expect(lookup.stdout).toStartWith(join(dir, "bin"));
    const result = await runChild(
      ["/bin/sh", "-ec", `${script}\necho "ID=$AGENT_ID"\necho "NAME=\${AGENT_NAME:-}"`],
      { env, timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS },
    );
    expectChildOk(result, file);
    return {
      id: result.stdout.match(/^ID=(.*)$/m)?.[1],
      name: result.stdout.match(/^NAME=(.*)$/m)?.[1],
      stored: readFileSync(idFile, "utf8").trim(),
      usedPathCommand: existsSync(used),
    };
  }

  for (const [index, file] of Object.keys(wrappers).entries()) {
    test(`${file}: creates and reloads the agent id with system commands`, async () => {
      const created = await runWrapper(file, `wrapper-new-${index}`);
      expect(created.usedPathCommand).toBe(false);
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(created.stored).toBe(created.id!);

      const loaded = await runWrapper(file, `wrapper-stored-${index}`, "stored-agent-id");
      expect(loaded.usedPathCommand).toBe(false);
      expect(loaded.id).toBe("stored-agent-id");
      if (file.startsWith("charts/")) expect(loaded.name).not.toBe("");
    });
  }
});
