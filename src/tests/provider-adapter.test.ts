import { describe, expect, test } from "bun:test";
import { createProviderAdapter } from "../providers";
import { ClaudeAdapter } from "../providers/claude-adapter";
import { OpencodeAdapter } from "../providers/opencode-adapter";
import { PiMonoAdapter } from "../providers/pi-mono-adapter";

describe("createProviderAdapter", () => {
  test("returns ClaudeAdapter for 'claude'", async () => {
    const adapter = await createProviderAdapter("claude");
    expect(adapter).toBeInstanceOf(ClaudeAdapter);
    expect(adapter.name).toBe("claude");
  });

  test("returns PiMonoAdapter for 'pi'", async () => {
    const adapter = await createProviderAdapter("pi");
    expect(adapter).toBeInstanceOf(PiMonoAdapter);
    expect(adapter.name).toBe("pi");
  });

  test("returns OpencodeAdapter for 'opencode'", async () => {
    const adapter = await createProviderAdapter("opencode");
    expect(adapter).toBeInstanceOf(OpencodeAdapter);
    expect(adapter.name).toBe("opencode");
  });

  test("throws for empty string", async () => {
    await expect(createProviderAdapter("")).rejects.toThrow("Unknown HARNESS_PROVIDER");
  });
});
