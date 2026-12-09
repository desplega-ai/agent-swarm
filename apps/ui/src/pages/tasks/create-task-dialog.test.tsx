import { expect, test } from "bun:test";
import { resolve } from "node:path";

// The root test runner maps @/* to backend src; isolate the UI aliases and DOM
// mocks in a child rather than changing shared root config or mock state.
test("create-task dialog interaction and native-selector HTTP wiring", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      "--tsconfig-override",
      "tsconfig.app.json",
      "./src/pages/tasks/create-task-dialog.fixture.tsx",
    ],
    {
      cwd: resolve(import.meta.dir, "../../.."),
      env: process.env,
      timeout: 30_000,
      killSignal: "SIGKILL",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ exitCode, output: exitCode === 0 ? "ok" : stdout + stderr }).toEqual({
    exitCode: 0,
    output: "ok",
  });
  expect(stderr).toContain("3 pass");
}, 35_000);
