import { expect, it } from "vitest";
import { publicReadOpenApi } from "../src/public-api/openapi";

it("serializes the v1 read-only contract as OpenAPI 3.1 JSON", () => {
  const spec = JSON.parse(JSON.stringify(publicReadOpenApi()));
  expect(spec.openapi).toBe("3.1.0");
  expect(spec.security).toEqual([{ personalToken: [] }]);
  expect(spec.components.securitySchemes.personalToken).toMatchObject({ type: "http", scheme: "bearer" });
  const expected = {
    "/v1/pages/{id}": ["pages:read", ["id", "title", "blocks"]],
    "/v1/databases/{id}": ["databases:read", ["id", "title"]],
    "/v1/databases/{id}/records": ["records:read", ["items", "nextCursor"]],
    "/v1/assets/{id}": ["assets:read", ["id", "mime", "size"]],
  };
  expect(Object.keys(spec.paths)).toEqual(Object.keys(expected));
  for (const [path, [scope, fields]] of Object.entries(expected)) {
    const definition = spec.paths[path];
    expect(Object.keys(definition)).toEqual(["get"]);
    const { parameters, responses } = definition.get;
    expect(definition.get["x-required-scope"]).toBe(scope);
    expect(parameters[0]).toMatchObject({ in: "path", name: "id", required: true });
    expect(parameters[1]).toMatchObject({ in: "header", name: "If-None-Match" });
    expect(Object.keys(responses)).toEqual(["200", "304", "400", "401", "403", "404", "405", "429", "503"]);
    for (const status of [200, 304]) expect(responses[status].headers.ETag.required).toBe(true);
    expect(responses[304].content).toBeUndefined();
    expect(responses[429].headers["Retry-After"].schema.type).toBe("integer");
    const schema = responses[200].content["application/json"].schema;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(fields);
    expect(Object.keys(schema.properties)).toEqual(fields);
    if (scope === "records:read") {
      expect(parameters[2]).toMatchObject({ name: "limit", schema: { default: 25, minimum: 1, maximum: 100 } });
      expect(parameters[3]).toMatchObject({ name: "cursor", in: "query" });
      expect(schema.properties.items.items.required).toEqual(["id", "title"]);
      expect(schema.properties.items.maxItems).toBe(100);
    } else expect(parameters).toHaveLength(2);
  }
});
