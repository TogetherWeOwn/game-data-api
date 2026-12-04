import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createClient } from "@hey-api/openapi-ts";
import { build } from "esbuild";
import { validateOpenApiExamples } from "./validate-openapi-examples.mjs";

const output = fileURLToPath(new URL("../packages/client/src/generated", import.meta.url));
const dist = new URL("../packages/client/dist/", import.meta.url);
const source = process.argv[2];
let document;
if (source) {
  const response = await fetch(new URL("/v1/openapi.json", source));
  if (!response.ok) throw new Error(`OpenAPI fetch failed with HTTP ${response.status}`);
  document = await response.json();
} else {
  // Use the same document function as the Worker so a clean build needs no running service.
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../src/openapi.ts", import.meta.url))],
    bundle: true, platform: "node", format: "esm", write: false,
  });
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
  const { openApiDocument } = await import(moduleUrl);
  document = openApiDocument();
}

// The full spec still documents the entitled views, signed images and operator routes.
// Generate the customer package only from the public operations and properties.
function withoutInternal(value) {
  if (Array.isArray(value)) return value.filter((item) => !item?.["x-internal"]).map(withoutInternal);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => !key.startsWith("x-internal") && !child?.["x-internal"])
    .map(([key, child]) => [key, key === "enum" && value["x-internal-enum"]
      ? child.filter((item) => !value["x-internal-enum"].includes(item))
      : withoutInternal(child)]));
}

const paths = {};
const routes = {};
const operationTypes = [];
for (const [path, methods] of Object.entries(document.paths)) {
  for (const [method, operation] of Object.entries(methods)) {
    if (!operation.operationId) continue;
    const { operationId } = operation;
    (paths[path] ??= {})[method] = withoutInternal(operation);
    routes[operationId] = { path, method: method.toUpperCase(), auth: operation.security?.some((scheme) => "apiKey" in scheme) ?? false };
    const name = operationId[0].toUpperCase() + operationId.slice(1);
    const hasSuccess = Object.keys(operation.responses).some((status) => status.startsWith("2"));
    operationTypes.push({ operationId, data: `${name}Data`, result: hasSuccess ? `${name}Response` : "never" });
  }
}
if (!Object.keys(routes).length) throw new Error("This OpenAPI document has no customer operation IDs");

validateOpenApiExamples(document, paths);

const contract = { ...document, paths };
await createClient({
  input: contract,
  output: { path: output, indexFile: false, importFileExtension: ".js" },
  plugins: ["@hey-api/typescript"],
});

const imports = operationTypes.flatMap(({ data, result }) => result === "never" ? [data] : [data, result]).join(", ");
const operations = operationTypes.map(({ operationId, data, result }) => `  ${operationId}: { data: ${data}; result: ${result} };`).join("\n");
await writeFile(`${output}/operations.ts`, `// Generated from the Game Data API OpenAPI document.\nimport type { ${imports} } from "./types.gen.js";\n\nexport interface Operations {\n${operations}\n}\n\nexport const routes = ${JSON.stringify(routes, null, 2)} as const;\n`);
await mkdir(dist, { recursive: true });
await writeFile(new URL("openapi.json", dist), JSON.stringify(contract, null, 2) + "\n");
