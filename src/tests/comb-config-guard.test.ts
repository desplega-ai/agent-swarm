import { describe, expect, test } from "bun:test";
import { validateConfigValue } from "../be/swarm-config-guard";

describe("Comb config keys", () => {
  test("COMB_ENABLED accepts boolean literals only", () => {
    for (const value of ["true", "false", "1", "0", " TRUE "]) {
      expect(validateConfigValue("COMB_ENABLED", value)).toBeNull();
    }
    for (const value of ["yes", "on", ""]) {
      expect(validateConfigValue("COMB_ENABLED", value)).toContain("Invalid COMB_ENABLED");
    }
  });

  test("AGENT_FS_PUBLIC_URL accepts blank or an http(s) base URL", () => {
    for (const value of ["", "http://localhost:7433", "https://agent-fs.example.com/base"]) {
      expect(validateConfigValue("AGENT_FS_PUBLIC_URL", value)).toBeNull();
    }
    for (const value of [
      "agent-fs.example.com",
      "not a url",
      "ftp://agent-fs.example.com",
      "https://agent-fs.example.com/?x=1",
      "https://agent-fs.example.com/#frag",
    ]) {
      expect(validateConfigValue("AGENT_FS_PUBLIC_URL", value)).toContain(
        "Invalid AGENT_FS_PUBLIC_URL",
      );
    }
  });

  test("APP_URL accepts blank or comma-separated http(s) URLs", () => {
    for (const value of [
      "",
      "https://app.example.com",
      "http://localhost:5274/",
      " https://app.example.com, http://localhost:5274 ",
    ]) {
      expect(validateConfigValue("APP_URL", value)).toBeNull();
    }
    for (const value of [
      "app.example.com",
      "ftp://app.example.com",
      "https://app.example.com/?x=1",
      "https://app.example.com,",
      "https://app.example.com, nope",
      true,
    ]) {
      expect(validateConfigValue("APP_URL", value)).toContain("Invalid APP_URL");
    }
  });
});
