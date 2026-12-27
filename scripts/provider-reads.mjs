import { existsSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import legacy from "./provider-defaults.json" with { type: "json" };

// ESLint can start in any folder. The list names its files from the top of the repository.
const root = fileURLToPath(new URL("..", import.meta.url));

for (const file of Object.keys(legacy)) {
  if (!existsSync(new URL("../" + file, import.meta.url)))
    throw new Error(`Remove deleted ${file} from scripts/provider-defaults.json`);
}

function fallback(node) {
  if (node?.type === "TSAsExpression" || node?.type === "TSSatisfiesExpression")
    return fallback(node.expression);
  return (
    node?.value === 0 ||
    node?.value === null ||
    (node?.type === "ArrayExpression" && !node.elements.length)
  );
}

function testsAnswer(node) {
  if (node.type === "LogicalExpression") return testsAnswer(node.left) || testsAnswer(node.right);
  if (node.type !== "BinaryExpression") return true;
  return (
    node.left.type === "UnaryExpression" ||
    ["status", "result"].includes(node.left.property?.name) ||
    node.right.value === null ||
    node.right.name === "undefined" ||
    typeof node.right.value === "string" ||
    typeof node.right.value === "boolean"
  );
}

function rejectsZero(test) {
  if (test.type === "LogicalExpression" && test.operator === "||")
    return rejectsZero(test.left) || rejectsZero(test.right);
  if (test.type === "UnaryExpression" && test.operator === "!")
    return ["Identifier", "MemberExpression", "ChainExpression"].includes(test.argument.type);
  return (
    test.type === "BinaryExpression" &&
    test.right.value === 0 &&
    ["===", "==", "<="].includes(test.operator)
  );
}

export const providerReads = {
  meta: {
    messages: {
      fallback:
        "Use readProvider() from src/provider.ts and handle missing and unreadable answers explicitly. {{site}}",
      zero: "Use readDecimalPrice() from src/prices/money.ts. A reported zero is a price. {{site}}",
      stale: "Remove the obsolete entry from scripts/provider-defaults.json. {{site}}",
    },
  },
  create(context) {
    const file = relative(root, context.filename).split(sep).join("/");
    const remaining = [...(legacy[file] ?? [])];
    const source = context.sourceCode;
    const text = (node) => source.getText(node).replace(/\s+/g, " ");
    function check(node, messageId = "fallback", expression = text(node)) {
      const owner = source
        .getAncestors(node)
        .reverse()
        .find(
          (parent) =>
            parent.type === "FunctionDeclaration" ||
            parent.init?.type === "ArrowFunctionExpression",
        );
      const site = `${owner?.id?.name ?? "<module>"}: ${expression}`;
      const index = remaining.indexOf(site);
      if (index >= 0) remaining.splice(index, 1);
      else context.report({ node, messageId, data: { site } });
    }
    return {
      LogicalExpression(node) {
        if (node.operator === "&&") return;
        const emptyFilter =
          node.right.value === "" && node.left.callee?.object?.property?.name === "searchParams";
        if (fallback(node.right) || emptyFilter) check(node);
      },
      AssignmentExpression(node) {
        if (["??=", "||="].includes(node.operator) && fallback(node.right)) check(node);
      },
      AssignmentPattern(node) {
        if (["Property", "ArrayPattern"].includes(node.parent.type) && fallback(node.right))
          check(node);
      },
      ConditionalExpression(node) {
        if ((fallback(node.consequent) || fallback(node.alternate)) && testsAnswer(node.test))
          check(node);
      },
      ArrowFunctionExpression(node) {
        if (node.parent.callee?.property?.name === "catch" && fallback(node.body)) check(node);
      },
      ReturnStatement(node) {
        const parent = node.parent.type === "BlockStatement" ? node.parent.parent : node.parent;
        if (parent.type === "CatchClause" && fallback(node.argument))
          check(node, "fallback", `catch ${text(node)}`);
        if (parent.type === "SwitchCase" && fallback(node.argument))
          check(node, "fallback", text(parent));
        if (parent.type !== "IfStatement") return;
        const result = node.argument;
        if (
          fallback(result) &&
          (testsAnswer(parent.test) || (result.value === null && rejectsZero(parent.test)))
        )
          check(node, "fallback", `if (${text(parent.test)}) ${text(node)}`);
        if (
          rejectsZero(parent.test) &&
          ((typeof result?.value === "string" && /price|amount/i.test(result.value)) ||
            result?.properties?.some(
              (p) => p.key?.name === "status" && p.value.value === "no_price",
            ))
        )
          check(node, "zero", `if (${text(parent.test)}) ${text(node)}`);
      },
      "Program:exit"(node) {
        for (const site of remaining) context.report({ node, messageId: "stale", data: { site } });
      },
    };
  },
};
