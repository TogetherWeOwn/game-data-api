import type { openApiDocument } from "../openapi";
import type { OpenApiOperation } from "../openapi-examples";
import { STEAM_WINTER_SALE_2026 } from "../public-api";
import { assetResponse } from "./assets";

const filename = "game-data-api-steam-sale.postman_collection.json";
export const POSTMAN_QUICKSTART_PATH = `/docs/${filename}`;

type OpenApiDocument = ReturnType<typeof openApiDocument>;

const requests = [
  { path: "/v1/prices/{store}/{productId}", name: "Free — Current Steam price" },
  { path: "/v1/prices/{store}/{productId}/lows", name: "Starter — Steam sale lows" },
] as const;

export function postmanQuickstart(origin: string, document: OpenApiDocument): Response {
  const baseUrl = new URL(document.servers[0].url, origin).href.replace(/\/$/, "");
  const scheme = document.components.securitySchemes.apiKey.scheme;
  const item = requests.map(({ path, name }) => {
    const operation = document.paths[path].get as OpenApiOperation;
    const parameters = operation.parameters ?? [];
    const pathname = path.replace(/\{([^}]+)\}/g, (_match, key: string) => {
      const example = parameters.find((parameter) => parameter.in === "path" && parameter.name === key)?.example;
      if (example === undefined) throw new Error(`Missing OpenAPI example for ${key} in ${path}`);
      return encodeURIComponent(String(example));
    });
    const query = parameters.filter((parameter) => parameter.in === "query").flatMap((parameter) => {
      if (parameter.name === "event") {
        const { id, startsAt } = STEAM_WINTER_SALE_2026;
        return [{ key: parameter.name, value: id, disabled: true,
          description: `Enable from ${startsAt} to request the Winter Sale explicitly.` }];
      }
      return parameter.example === undefined ? [] : [{ key: parameter.name, value: String(parameter.example), disabled: false,
        description: parameter.description }];
    });
    const search = new URLSearchParams(query.filter(({ disabled }) => !disabled).map(({ key, value }) => [key, value]));
    const request = {
      method: "GET",
      description: [operation.summary, operation.description].filter(Boolean).join("\n\n"),
      url: {
        raw: `{{baseUrl}}${pathname}${search.size ? `?${search}` : ""}`,
        host: ["{{baseUrl}}"],
        path: pathname.slice(1).split("/"),
        query,
      },
    };
    const example = operation.responses?.["200"]?.content?.["application/json"]?.examples?.default;
    if (!example) throw new Error(`Missing OpenAPI response example for ${path}`);
    return { name, request, response: [{
      name: "Example response",
      originalRequest: request,
      status: "OK",
      code: 200,
      header: [{ key: "Content-Type", value: "application/json" }],
      body: JSON.stringify(example.value, null, 2),
    }] };
  });
  const collection = {
    info: {
      name: `${document.info.title} — Steam Sale Quickstart`,
      description: "Set apiKey to your key locally in Postman. Use a Free key for the current price or a Starter, Pro or Business key for sale lows.",
      schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    auth: { type: scheme, [scheme]: [{ key: "token", value: "{{apiKey}}", type: "string" }] },
    variable: [{ key: "baseUrl", value: baseUrl, type: "string" }, { key: "apiKey", value: "", type: "string" }],
    item,
  };
  const response = assetResponse(`${JSON.stringify(collection, null, 2)}\n`, "application/json; charset=utf-8");
  response.headers.set("Content-Disposition", `attachment; filename="${filename}"`);
  return response;
}
