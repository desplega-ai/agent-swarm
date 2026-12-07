import { describe, expect, test } from "bun:test";
import {
  type CommandResult,
  type CommandRunner,
  resolveContainerEngine,
  resolveContainerEnginePreference,
} from "../commands/onboard/container-engine.ts";

const ok = (stdout: string, stderr = ""): CommandResult => ({ exitCode: 0, stdout, stderr });
const missing: CommandResult = { exitCode: 127, stdout: "", stderr: "not found" };

/** Mocked runner keyed by the joined argv; unknown commands behave like a missing binary. */
function mockRunner(responses: Record<string, CommandResult>): CommandRunner & {
  calls: string[];
} {
  const calls: string[] = [];
  const run = async (argv: string[]) => {
    const key = argv.join(" ");
    calls.push(key);
    return responses[key] ?? missing;
  };
  return Object.assign(run, { calls });
}

const DOCKER = {
  "docker --version": ok("Docker version 27.3.1, build ce12230\n"),
  "docker compose version": ok("Docker Compose version v2.29.7\n"),
};
const PODMAN = {
  "podman --version": ok("podman version 5.2.3\n"),
  "podman compose version": ok(
    "docker-compose version 2.29.7\n",
    ">>>> Executing external compose provider ...\n",
  ),
};

describe("resolveContainerEngine", () => {
  test("auto keeps Docker when both engines are installed", async () => {
    const run = mockRunner({ ...DOCKER, ...PODMAN });
    const result = await resolveContainerEngine("auto", run);
    expect(result.ok).toBe(true);
    expect(result.engine).toBe("docker");
    expect(run.calls.some((c) => c.startsWith("podman"))).toBe(false);
  });

  test("auto falls back to Podman when Docker is absent", async () => {
    const result = await resolveContainerEngine("auto", mockRunner(PODMAN));
    expect(result.ok).toBe(true);
    expect(result.engine).toBe("podman");
    if (result.ok) {
      expect(result.probe.binary.version).toBe("podman version 5.2.3");
      expect(result.probe.compose.version).toBe("docker-compose version 2.29.7");
    }
  });

  test("explicit docker fails when Docker is missing, even if Podman works", async () => {
    const run = mockRunner(PODMAN);
    const result = await resolveContainerEngine("docker", run);
    expect(result.ok).toBe(false);
    expect(result.engine).toBe("docker");
    if (!result.ok) {
      expect(result.error).toBe("Docker not found");
      expect(result.probe?.binary.hint).toContain("docs.docker.com");
    }
    expect(run.calls).toEqual(["docker --version"]);
  });
});

describe("resolveContainerEnginePreference", () => {
  const ENV = "AGENT_SWARM_CONTAINER_ENGINE";

  test("reads the env var when the flag is absent", () => {
    for (const value of ["auto", "docker", "podman"]) {
      expect(resolveContainerEnginePreference(undefined, { [ENV]: value })).toEqual({
        ok: true,
        value,
      });
    }
  });

  test("the flag wins over the env var", () => {
    expect(resolveContainerEnginePreference("docker", { [ENV]: "podman" })).toEqual({
      ok: true,
      value: "docker",
    });
    expect(resolveContainerEnginePreference("auto", { [ENV]: "podman" })).toEqual({
      ok: true,
      value: "auto",
    });
  });
});
