import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import * as z from "zod";

// Adds `.openapi()` to zod before the schemas in this package name their
// OpenAPI components. The hoisted linker in bunfig.toml gives this package and
// the host one shared zod copy, and `extendZodWithOpenApi` is idempotent on it.
extendZodWithOpenApi(z);

export { z };
