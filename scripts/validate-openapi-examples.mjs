import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

export function validateOpenApiExamples(document, paths) {
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  const validate = (schema, value, label) => {
    if (!schema) throw new Error(`Missing schema for ${label}`);
    // OpenAPI component references are relative to the document, including nested references.
    const check = ajv.compile({ ...schema, components: document.components });
    if (!check(value)) throw new Error(`${label}: ${ajv.errorsText(check.errors)}`);
  };
  const json = "application/json";
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      const route = `${method.toUpperCase()} ${path}`;
      for (const parameter of operation.parameters ?? []) {
        if (parameter.example !== undefined) validate(parameter.schema, parameter.example, `${route} ${parameter.name}`);
        else if (parameter.required) throw new Error(`Missing request example for ${route} ${parameter.name}`);
      }
      if (operation.requestBody) {
        const media = operation.requestBody.content[json];
        validate(media.schema, media.example, `${route} request body`);
      }
      for (const [status, response] of Object.entries(operation.responses)) {
        const media = response.content?.[json];
        if (!media && !status.startsWith("2")) continue;
        if (!media?.examples || !Object.keys(media.examples).length) throw new Error(`Missing response example for ${route} ${status}`);
        for (const [name, { value }] of Object.entries(media.examples)) validate(media.schema, value, `${route} ${status} ${name}`);
      }
    }
  }
}
