import { describe, expect, test } from "bun:test";
import { azureBaseUrl } from "./azure-embeddings";

describe("azureBaseUrl", () => {
  test("a resource name becomes the Foundry v1 URL", () => {
    expect(azureBaseUrl(" my-resource ")).toBe(
      "https://my-resource.services.ai.azure.com/openai/v1",
    );
  });

  test("any URL of the resource keeps its origin and gets /openai/v1", () => {
    for (const input of [
      "https://my-resource.services.ai.azure.com",
      "https://my-resource.services.ai.azure.com/",
      "https://my-resource.services.ai.azure.com/openai/v1",
      "https://my-resource.services.ai.azure.com/api/projects/demo",
      "my-resource.services.ai.azure.com",
    ]) {
      expect(azureBaseUrl(input)).toBe("https://my-resource.services.ai.azure.com/openai/v1");
    }
    expect(azureBaseUrl("https://legacy.openai.azure.com")).toBe(
      "https://legacy.openai.azure.com/openai/v1",
    );
  });
});
