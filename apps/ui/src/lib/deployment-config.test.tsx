import { describe, expect, test } from "bun:test";
import { parseUiDeploymentConfig } from "./deployment-config";

describe("parseUiDeploymentConfig", () => {
  test("normalizes a fixed demo deployment", () => {
    expect(
      parseUiDeploymentConfig({
        VITE_API_URL: " https://demo-api.example.com/ ",
        VITE_API_KEY: " demo-key ",
        VITE_USER_ID: " user-123 ",
        VITE_DEMO_MODE: "true",
      }),
    ).toEqual({
      apiUrl: "https://demo-api.example.com",
      apiKey: "demo-key",
      signInApiUrl: null,
      userId: "user-123",
      demoMode: true,
      agentPreview: false,
    });
  });

  test("reads the sign-in API URL without a key", () => {
    expect(
      parseUiDeploymentConfig({ VITE_SWARM_API_URL: " https://api.example.com/ " }),
    ).toMatchObject({ apiUrl: null, apiKey: null, signInApiUrl: "https://api.example.com" });
  });

  test("turns on agent preview only for the ui:dev flag", () => {
    expect(parseUiDeploymentConfig({ VITE_AGENT_PREVIEW: "1" }).agentPreview).toBe(true);
    expect(parseUiDeploymentConfig({ VITE_AGENT_PREVIEW: "true" }).agentPreview).toBe(true);
    expect(parseUiDeploymentConfig({ VITE_AGENT_PREVIEW: "0" }).agentPreview).toBe(false);
    expect(parseUiDeploymentConfig({ VITE_DEMO_MODE: "1" }).agentPreview).toBe(false);
  });

  test("rejects an incomplete fixed connection", () => {
    expect(() => parseUiDeploymentConfig({ VITE_API_URL: "https://demo.example.com" })).toThrow(
      "VITE_API_URL and VITE_API_KEY must be set together.",
    );
  });
});
