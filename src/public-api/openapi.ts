import { z } from "zod";
import { cursor, DEFAULT_LIMIT, failures, MAX_LIMIT, REQUESTS_PER_MINUTE, resourceId, resources, routes } from "./contract";

const etag = { ETag: { required: true, schema: { type: "string" } } };
const errorHeaders: Record<number, object> = {
  401: { "WWW-Authenticate": { schema: { const: "Bearer" } } },
  405: { Allow: { schema: { const: "GET" } } },
  429: { "Retry-After": { schema: { type: "integer", minimum: 1, maximum: 60 } } },
};

function json(schema: z.ZodType) {
  return { "application/json": { schema: z.toJSONSchema(schema) } };
}

export function publicReadOpenApi() {
  const errors = Object.fromEntries(Object.entries(failures).map(([code, status]) => [status, {
    description: code,
    headers: errorHeaders[status] ?? {},
    content: json(z.strictObject({ code: z.literal(code) })),
  }]));
  const pagination = [
    {
      in: "query", name: "limit",
      schema: { type: "integer", minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
    },
    {
      in: "query", name: "cursor", schema: z.toJSONSchema(cursor),
      description: "Opaque nextCursor, ordered by record position then ID. Restart after access or ordering changes.",
    },
  ];
  const paths = Object.fromEntries(resources.map(resource => {
    const { path, scope, schema } = routes[resource];
    return [path, { get: {
      operationId: "read_" + resource,
      description: "Required personal token scope: " + scope,
      "x-required-scope": scope,
      parameters: [
        { in: "path", name: "id", required: true, schema: z.toJSONSchema(resourceId) },
        { in: "header", name: "If-None-Match", schema: { type: "string" } },
        ...(resource === "records" ? pagination : []),
      ],
      responses: {
        200: { description: "OK", headers: etag, content: json(schema) },
        304: { description: "Not modified", headers: etag },
        ...errors,
      },
    } }];
  }));
  return {
    openapi: "3.1.0",
    info: {
      title: "Folio Read API", version: "1.0.0",
      description: REQUESTS_PER_MINUTE + " requests per personal token per UTC minute. Assets return metadata only.",
    },
    components: { securitySchemes: { personalToken: { type: "http", scheme: "bearer", bearerFormat: "Personal token" } } },
    security: [{ personalToken: [] }],
    paths,
  };
}
