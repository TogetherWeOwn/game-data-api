import { EXAMPLE_GAME_ID } from "../public-api";
import type { DocOperation } from "./docs";

export const EXAMPLE_USER_AGENT = "my-game-app/1.0";

export function requestExamples({ auth, method, path, operation }: DocOperation, origin: string) {
  if (operation.security?.some((scheme) => "exportSignature" in scheme)) {
    return {
      env: "GDA_EXPORT_URL",
      curl: 'curl --fail-with-body --output export.ndjson -H "Authorization: Bearer $GDA_KEY" "$GDA_EXPORT_URL"',
      typescript: [
        'import { createWriteStream } from "node:fs";',
        'import { pipeline } from "node:stream/promises";',
        "const response = await fetch(process.env.GDA_EXPORT_URL!, {",
        '  headers: { Authorization: `Bearer ${process.env.GDA_KEY}` },',
        "});",
        'if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}: ${await response.text()}`);',
        'await pipeline(response.body, createWriteStream("export.ndjson"));',
      ].join("\n"),
      python: [
        "from os import environ",
        "import requests",
        'headers = {"Authorization": f"Bearer {environ[\'GDA_KEY\']}"}',
        'response = requests.get(environ["GDA_EXPORT_URL"], headers=headers, stream=True, timeout=60)',
        "with response:",
        "    response.raise_for_status()",
        '    with open("export.ndjson", "wb") as file:',
        "        for chunk in response.iter_content(chunk_size=65536):",
        "            file.write(chunk)",
      ].join("\n"),
      pythonStdlib: [
        "from os import environ",
        "from shutil import copyfileobj",
        "from urllib.request import Request, urlopen",
        "",
        "request = Request(",
        '    environ["GDA_EXPORT_URL"],',
        `    headers={"Authorization": f"Bearer {environ['GDA_KEY']}", "User-Agent": "${EXAMPLE_USER_AGENT}"},`,
        ")",
        'with urlopen(request, timeout=60) as response, open("export.ndjson", "wb") as file:',
        "    copyfileobj(response, file)",
      ].join("\n"),
    };
  }
  const query = new URLSearchParams();
  const pathParams = new Map<string, string>();
  for (const { name, in: location, example } of operation.parameters ?? []) {
    if (example === undefined) continue;
    if (location === "path") pathParams.set(name, String(example));
    if (location === "query") query.set(name, String(example));
  }
  const body = operation.requestBody?.content["application/json"]?.example;
  const json = body === undefined ? undefined : JSON.stringify(body);
  const keyed = auth === "key";
  const targetKey = pathParams.has("keyId");
  const gamePath = pathParams.get("id") === EXAMPLE_GAME_ID;
  const gameBody = json?.includes(EXAMPLE_GAME_ID);
  const env = gamePath || gameBody ? "GDA_GAME_ID" : targetKey ? "GDA_TARGET_KEY_ID" : undefined;
  const dynamicParam = gamePath ? "id" : targetKey ? "keyId" : undefined;
  const url = (dynamic: string) => {
    const pathname = path.replace(/\{([^}]+)\}/g, (template, name) => {
      if (name === dynamicParam) return dynamic;
      return encodeURIComponent(pathParams.get(name) ?? template);
    });
    return `${origin}${pathname}${query.size ? `?${query}` : ""}`;
  };

  const curlBody = json?.replaceAll("'", "'\"'\"'").replace(`"${EXAMPLE_GAME_ID}"`, `"'"$GDA_GAME_ID"'"`);
  const curl = [
    "curl --fail-with-body",
    method === "GET" ? "" : `-X ${method}`,
    operation.responses?.["307"] ? "--location" : "",
    keyed ? '-H "Authorization: Bearer $GDA_KEY"' : "",
    curlBody ? `-H 'Content-Type: application/json' --data-raw '${curlBody}'` : "",
    `"${url(`\${${env}}`)}"`,
  ].filter(Boolean).join(" \\\n  ");

  const tsUrl = dynamicParam ? `\`${url(`\${encodeURIComponent(process.env.${env}!)}`)}\`` : JSON.stringify(url(""));
  const tsBody = json?.replace(`"${EXAMPLE_GAME_ID}"`, "process.env.GDA_GAME_ID!");
  const headers = [keyed ? "Authorization: `Bearer ${process.env.GDA_KEY}`" : "", json ? '"Content-Type": "application/json"' : ""].filter(Boolean);
  const tsOptions = [
    method === "GET" ? "" : `  method: "${method}",`,
    headers.length ? `  headers: { ${headers.join(", ")} },` : "",
    tsBody ? `  body: JSON.stringify(${tsBody}),` : "",
  ].filter(Boolean);
  const typescript = [
    `const response = await fetch(${tsUrl}${tsOptions.length ? `, {\n${tsOptions.join("\n")}\n}` : ""});`,
    'if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);',
    "console.log(await response.json());",
  ].join("\n");

  const pythonUrl = dynamicParam ? `f"${url(`{quote(environ['${env}'], safe='')}`)}"` : JSON.stringify(url(""));
  // The documented request bodies use objects containing strings, numbers and arrays.
  const pythonBody = json?.replace(`"${EXAMPLE_GAME_ID}"`, 'environ["GDA_GAME_ID"]');
  const python = [
    keyed || env ? "from os import environ" : "",
    dynamicParam ? "from urllib.parse import quote" : "",
    "import requests\n",
    `response = requests.${method.toLowerCase()}(`,
    `    ${pythonUrl},`,
    keyed ? '    headers={"Authorization": f"Bearer {environ[\'GDA_KEY\']}"},' : "",
    pythonBody ? `    json=${pythonBody},` : "",
    "    timeout=15,",
    ")",
    "response.raise_for_status()",
    "print(response.json())",
  ].filter(Boolean).join("\n");

  // Cloudflare refuses Python's default "Python-urllib/x.y" User-Agent with 403 error 1010.
  const stdlibHeaders = [
    keyed ? "\"Authorization\": f\"Bearer {environ['GDA_KEY']}\"" : "",
    pythonBody ? '"Content-Type": "application/json"' : "",
    `"User-Agent": "${EXAMPLE_USER_AGENT}"`,
  ].filter(Boolean);
  const pythonStdlib = [
    "import json",
    keyed || env ? "from os import environ" : "",
    dynamicParam ? "from urllib.parse import quote" : "",
    "from urllib.request import Request, urlopen\n",
    "request = Request(",
    `    ${pythonUrl},`,
    `    headers={${stdlibHeaders.join(", ")}},`,
    pythonBody ? `    data=json.dumps(${pythonBody}).encode(),` : "",
    method === "GET" ? "" : `    method="${method}",`,
    ")",
    "with urlopen(request, timeout=15) as response:",
    operation.responses?.["204"] ? "    print(response.status)" : "    print(json.load(response))",
  ].filter(Boolean).join("\n");

  return { curl, typescript, python, pythonStdlib, env };
}
