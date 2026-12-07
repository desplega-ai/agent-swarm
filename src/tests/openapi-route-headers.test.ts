/**
 * Request headers declared on a route must reach the generated spec as real
 * OpenAPI parameters — documenting them in prose leaves generated clients
 * unable to send them.
 */

import { describe, expect, test } from "bun:test";
import "../http/all-routes";
import { generateOpenApiSpec } from "../http/openapi";

type Parameter = {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: { type?: string };
};

const spec = JSON.parse(generateOpenApiSpec({ version: "test" })) as {
  paths: Record<string, Record<string, { parameters?: Parameter[] }>>;
};

function headerParams(path: string, method = "post"): Parameter[] {
  return (spec.paths[path]?.[method]?.parameters ?? []).filter((p) => p.in === "header");
}

/** Every operation whose contract includes the runtime identity. */
const RUNTIME_HEADER_OPERATIONS: Array<[string, string]> = [
  ["/ping", "post"],
  ["/close", "post"],
  ["/api/poll", "get"],
  ["/api/agents/{id}/credential-status", "put"],
  ["/api/scripts/run", "post"],
  ["/api/mcp-bridge", "post"],
];

describe("runtime identity header in OpenAPI", () => {
  for (const [path, method] of RUNTIME_HEADER_OPERATIONS) {
    test(`${method.toUpperCase()} ${path} declares X-Runtime-Instance-ID as a header parameter`, () => {
      const header = headerParams(path, method).find((p) => p.name === "X-Runtime-Instance-ID");
      expect(header).toBeDefined();
      expect(header?.in).toBe("header");
      expect(header?.schema?.type).toBe("string");
    });
  }
});
