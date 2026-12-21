import { parseStructuredText } from "@desplega/extensions/manifest-format";
import { type ExtensionWorkflowFile, ExtensionWorkflowFileSchema } from "../types";

/** Parse a YAML or JSON workflow file an extension ships and check its name prefix when required. */
export function parseWorkflowText(
  filename: string,
  text: string,
  extensionName: string,
  opts: { requireNamePrefix?: boolean } = {},
): ExtensionWorkflowFile {
  const parsed = ExtensionWorkflowFileSchema.safeParse(parseStructuredText(filename, text));
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `  ${issue.path.join(".") || "workflow"}: ${issue.message}`,
    );
    throw new Error(`${filename}: invalid workflow file\n${issues.join("\n")}`);
  }
  if (opts.requireNamePrefix !== false && !parsed.data.name.startsWith(`${extensionName}-`)) {
    throw new Error(`${filename}: workflow name must start with "${extensionName}-"`);
  }
  return parsed.data;
}
