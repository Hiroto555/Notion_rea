import { expect, it } from "vitest";
import { publicWriteOpenApi } from "../src/public-api/write/openapi";

it("publishes only the four authenticated writes with matching validators and failure statuses", () => {
  const spec = JSON.parse(JSON.stringify(publicWriteOpenApi()));
  expect(spec.openapi).toBe("3.1.0");
  expect(spec.security).toEqual([{ personalToken: [] }]);
  expect(spec.components.securitySchemes.personalToken).toMatchObject({ type: "http", scheme: "bearer" });
  const expected = {
    "/v1/pages": ["post", "pages:write", ["parentId", "title"]],
    "/v1/pages/{id}": ["patch", "pages:write", ["title"]],
    "/v1/databases/{id}/records": ["post", "records:write", ["title", "values"]],
    "/v1/records/{id}": ["patch", "records:write", ["title", "values"]],
  } as const;
  expect(Object.keys(spec.paths)).toEqual(Object.keys(expected));
  for (const [path, [method, scope, fields]] of Object.entries(expected)) {
    expect(Object.keys(spec.paths[path])).toEqual([method]);
    const operation = spec.paths[path][method];
    expect(operation["x-required-scope"]).toBe(scope);
    const params = operation.parameters;
    const patch = method === "patch";
    expect(params.map((p: { name: string }) => p.name)).toEqual([
      ...(path.includes("{id}") ? ["id"] : []), "Idempotency-Key", ...(patch ? ["If-Match"] : []),
    ]);
    for (const param of params) {
      expect(param.required).toBe(true);
      expect(param.in).toBe(param.name === "id" ? "path" : "header");
      expect(param.schema.pattern).toBeTruthy();
    }
    expect(operation.requestBody.required).toBe(true);
    const schema = operation.requestBody.content["application/json"].schema;
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual(fields);
    expect(schema.properties.title.maxLength).toBe(500);
    if (scope === "records:write") {
      expect(schema.properties.values.maxProperties).toBe(1000);
      if (patch) {
        expect(schema.minProperties).toBe(1);
        expect(schema.properties.values.minProperties).toBe(1);
      } else expect(schema.required).toEqual(["title"]);
    } else expect(schema.required).toEqual(fields);
    const responses = operation.responses;
    const success = responses[patch ? 200 : 201];
    expect(success.headers.ETag.required).toBe(true);
    expect(success.content["application/json"].schema).toMatchObject({
      additionalProperties: false, required: ["id", "revision"],
    });
    expect(responses[405].headers.Allow.schema.const).toBe(method.toUpperCase());
    expect(responses[429].headers["Retry-After"].schema.type).toBe("integer");
    expect(responses[403].description).toBe("insufficient_scope");
    expect(responses[409].description).toBe("idempotency_conflict");
    expect(responses[412]?.description).toBe(patch ? "precondition_failed" : undefined);
    expect(responses[428]?.description).toBe(patch ? "precondition_required" : undefined);
  }
});
