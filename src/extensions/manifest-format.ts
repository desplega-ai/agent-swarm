import { isBuiltinExtensionName } from "@desplega/extensions/install-policy";
import {
  type ManifestSourceContext,
  parseStructuredText,
} from "@desplega/extensions/manifest-format";
import { type ExtensionWorkflowFile, ExtensionWorkflowFileSchema } from "../types";

/** Parse a YAML or JSON workflow file an extension ships and check its name prefix. */
export function parseWorkflowText(
  filename: string,
  text: string,
  extensionName: string,
  context: ManifestSourceContext = {},
): ExtensionWorkflowFile {
  const parsed = ExtensionWorkflowFileSchema.safeParse(parseStructuredText(filename, text));
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `  ${issue.path.join(".") || "workflow"}: ${issue.message}`,
    );
    throw new Error(`${filename}: invalid workflow file\n${issues.join("\n")}`);
  }
  const trusted =
    context.source === "builtin" &&
    context.name === extensionName &&
    isBuiltinExtensionName(extensionName);
  if (!trusted && !parsed.data.name.startsWith(`${extensionName}-`)) {
    throw new Error(`${filename}: workflow name must start with "${extensionName}-"`);
  }
  return parsed.data;
}
