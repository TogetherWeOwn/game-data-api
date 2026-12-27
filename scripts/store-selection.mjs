import { existsSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import legacy from "./store-selection.json" with { type: "json" };

// ESLint can start in any folder. The list names its files from the top of the repository.
const root = fileURLToPath(new URL("..", import.meta.url));

for (const file of Object.keys(legacy)) {
  if (!existsSync(new URL("../" + file, import.meta.url)))
    throw new Error(`Remove deleted ${file} from scripts/store-selection.json`);
}

const functions = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const loops = new Set([
  "ForOfStatement",
  "ForInStatement",
  "ForStatement",
  "WhileStatement",
  "DoWhileStatement",
]);
const property = (node) => (node.computed ? node.property?.value : node.property?.name);

function iteration(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (loops.has(parent.type)) return parent;
    if (functions.has(parent.type)) {
      const call = parent.parent;
      if (
        call.type === "CallExpression" &&
        ["forEach", "map", "flatMap", "filter", "reduce", "reduceRight"].includes(
          property(call.callee),
        )
      )
        return parent;
      return;
    }
  }
}

function binding(source, target) {
  if (target.type !== "Identifier") return;
  for (let scope = source.getScope(target); scope; scope = scope.upper) {
    const variable = scope.set.get(target.name);
    if (variable) return variable.defs[0];
  }
}

function regexpMatch(source, object) {
  const expr = binding(source, object)?.node.init ?? object;
  return expr.type === "CallExpression" && property(expr.callee) === "exec";
}

export const storeSelection = {
  meta: {
    messages: {
      unsafe: "Use selectByIdentity from src/stores/select.ts instead of {{kind}} ({{site}}).",
      stale: "Remove obsolete selection from scripts/store-selection.json: {{site}}.",
    },
  },
  create(context) {
    const source = context.sourceCode;
    const file = relative(root, context.filename).split(sep).join("/");
    const remaining = [...(legacy[file] ?? [])];
    function check(node, kind) {
      const owner =
        source
          .getAncestors(node)
          .filter((p) => functions.has(p.type))
          .map((fn) => fn.id?.name ?? fn.parent.id?.name ?? fn.parent.key?.name)
          .findLast(Boolean) ?? "<module>";
      const site = owner + ": " + source.getText(node).replace(/\s+/g, " ");
      const index = remaining.indexOf(site);
      if (index >= 0) remaining.splice(index, 1);
      else context.report({ node, messageId: "unsafe", data: { kind, site } });
    }
    function write(node, target) {
      const loop = iteration(node);
      if (!loop) return;
      while (target.type === "MemberExpression") target = target.object;
      const name = binding(source, target)?.name;
      if (name && name.range[0] >= loop.range[0] && name.range[1] <= loop.range[1]) return;
      check(node, "overwriting a selection in a loop");
    }
    return {
      MemberExpression(node) {
        if (node.computed && [0, "0"].includes(property(node)) && !regexpMatch(source, node.object))
          check(node, "taking [0]");
      },
      VariableDeclarator(node) {
        if (node.init && node.id.type === "ArrayPattern" && node.id.elements.length === 1)
          check(node, "taking the first element");
      },
      CallExpression(node) {
        const method = property(node.callee);
        if (method === "find" || method === "findLast") check(node, "taking the first match");
        if (method === "at" && node.arguments[0]?.value === 0) check(node, "taking .at(0)");
        if (method === "set") write(node, node.callee.object);
      },
      AssignmentExpression(node) {
        if (node.operator === "=" && node.right.type !== "Literal") write(node, node.left);
      },
      "Program:exit"(node) {
        for (const site of remaining) context.report({ node, messageId: "stale", data: { site } });
      },
    };
  },
};
