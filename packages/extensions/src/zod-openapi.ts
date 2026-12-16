import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import * as z from "zod";

// Adds `.openapi()` to zod before the schemas in this package name their
// OpenAPI components. The host runs the same call. The call is idempotent, so
// the host and this package share one zod copy and one zod-to-openapi registry.
extendZodWithOpenApi(z);

export { z };
