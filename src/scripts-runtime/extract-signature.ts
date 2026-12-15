import ts from "typescript";
import { DURABLE_OBJECT_RESERVED_METHODS } from "./durable-object-base";

type MethodSignature = {
  argsType: string;
  resultType: string;
  description: string;
};

export type ScriptSignature = MethodSignature & {
  kind?: "durable";
  methods?: Record<string, MethodSignature>;
};

const FALLBACK_SIGNATURE: ScriptSignature = {
  argsType: "unknown",
  resultType: "unknown",
  description: "",
};

function getJsDocDescription(node: ts.Node, sourceFile: ts.SourceFile): string {
  const comments = ts.getJSDocCommentsAndTags(node);
  const comment = comments.find(ts.isJSDoc);
  if (!comment?.comment) return "";
  if (typeof comment.comment === "string") return comment.comment;
  return comment.comment.map((part) => part.getText(sourceFile)).join("");
}

function unwrapPromise(typeText: string): string {
  const trimmed = typeText.trim();
  if (trimmed.startsWith("Promise<") && trimmed.endsWith(">")) {
    return trimmed.slice("Promise<".length, -1).trim();
  }
  return trimmed;
}

function fromFunctionLike(
  node: ts.FunctionLikeDeclarationBase,
  sourceFile: ts.SourceFile,
): ScriptSignature {
  const [firstParam] = node.parameters;
  return {
    argsType: firstParam?.type?.getText(sourceFile) ?? "unknown",
    resultType: unwrapPromise(node.type?.getText(sourceFile) ?? "unknown"),
    description: getJsDocDescription(node, sourceFile),
  };
}

function isExportDefault(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)
  );
}

export function extractScriptSignature(source: string): ScriptSignature {
  try {
    const sourceFile = ts.createSourceFile(
      "user-script.ts",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const parseDiagnostics = (
      sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }
    ).parseDiagnostics;
    if (parseDiagnostics && parseDiagnostics.length > 0) return FALLBACK_SIGNATURE;

    const durableNames = new Set<string>();
    const durableNamespaces = new Set<string>();
    const classes = new Map<string, ts.ClassDeclaration>();
    const functions = new Map<string, { fn: ts.FunctionLikeDeclarationBase; docNode: ts.Node }>();
    for (const statement of sourceFile.statements) {
      if (ts.isClassDeclaration(statement) && statement.name) {
        classes.set(statement.name.text, statement);
      }
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        functions.set(statement.name.text, { fn: statement, docNode: statement });
      }
      if (ts.isVariableStatement(statement)) {
        for (const decl of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          ) {
            functions.set(decl.name.text, {
              fn: decl.initializer,
              docNode: statement,
            });
          }
        }
      }
      if (
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === "swarm-sdk"
      ) {
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          durableNamespaces.add(bindings.name.text);
        }
        if (bindings && ts.isNamedImports(bindings)) {
          for (const binding of bindings.elements) {
            if ((binding.propertyName ?? binding.name).text === "DurableObject") {
              durableNames.add(binding.name.text);
            }
          }
        }
      }
    }

    for (const statement of sourceFile.statements) {
      const exportedClass =
        ts.isClassDeclaration(statement) && isExportDefault(statement)
          ? statement
          : ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)
            ? classes.get(statement.expression.text)
            : undefined;
      const lineage: ts.ClassDeclaration[] = [];
      let current = exportedClass;
      let durable = false;
      while (current && !lineage.includes(current)) {
        lineage.push(current);
        const base = current.heritageClauses?.find(
          (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
        )?.types[0]?.expression;
        if (
          base &&
          ((ts.isIdentifier(base) && durableNames.has(base.text)) ||
            (ts.isPropertyAccessExpression(base) &&
              ts.isIdentifier(base.expression) &&
              durableNamespaces.has(base.expression.text) &&
              base.name.text === "DurableObject"))
        ) {
          durable = true;
          break;
        }
        current = base && ts.isIdentifier(base) ? classes.get(base.text) : undefined;
      }
      if (durable && exportedClass) {
        const methods: Record<string, MethodSignature> = Object.create(null);
        const seen = new Set<string>();
        for (const declaration of lineage) {
          for (const member of declaration.members) {
            if (
              (ts.canHaveModifiers(member) &&
                ts
                  .getModifiers(member)
                  ?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)) ||
              !member.name ||
              !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
            ) {
              continue;
            }
            const name = member.name.text;
            if (seen.has(name)) continue;
            seen.add(name);
            if (
              !ts.isMethodDeclaration(member) ||
              name.startsWith("_") ||
              DURABLE_OBJECT_RESERVED_METHODS.has(name)
            ) {
              continue;
            }
            methods[name] = fromFunctionLike(member, sourceFile);
          }
        }
        return {
          kind: "durable",
          methods,
          argsType: "unknown",
          resultType: "unknown",
          description: getJsDocDescription(exportedClass, sourceFile),
        };
      }
      if (ts.isFunctionDeclaration(statement) && isExportDefault(statement)) {
        return fromFunctionLike(statement, sourceFile);
      }

      if (ts.isExportAssignment(statement)) {
        const expression = statement.expression;
        if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) {
          return fromFunctionLike(expression, sourceFile);
        }
        if (ts.isIdentifier(expression)) {
          const entry = functions.get(expression.text);
          if (entry) {
            const sig = fromFunctionLike(entry.fn, sourceFile);
            if (!sig.description) {
              sig.description =
                getJsDocDescription(entry.docNode, sourceFile) ||
                getJsDocDescription(statement, sourceFile);
            }
            return sig;
          }
        }
      }
    }
  } catch {
    return FALLBACK_SIGNATURE;
  }

  return FALLBACK_SIGNATURE;
}
