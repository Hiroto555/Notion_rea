import { z } from "zod";
import { REQUESTS_PER_MINUTE } from "../contract";
import {
  actions, idempotencyKey, ifMatch, MAX_BODY_BYTES, result, writeFailures, writeId, writeRoutes,
} from "./contract";

function json(schema: z.ZodType) {
  return { "application/json": { schema: z.toJSONSchema(schema) } };
}

export function publicWriteOpenApi() {
  const etag = { type: "string", pattern: '^"[0-9a-f]{64}"$' };
  const paths = Object.fromEntries(actions.map(action => {
    const { path, method, scope, body } = writeRoutes[action];
    const patch = method === "PATCH";
    const headers: Record<number, object> = {
      401: { "WWW-Authenticate": { schema: { const: "Bearer" } } },
      405: { Allow: { schema: { const: method } } },
      412: { ETag: { schema: etag, description: "Current write validator if available. Refetch before retrying." } },
      429: { "Retry-After": { schema: { type: "integer", minimum: 1, maximum: 60 } } },
    };
    const errors = Object.fromEntries(Object.entries(writeFailures)
      .filter(([, status]) => patch || (status !== 412 && status !== 428))
      .map(([code, status]) => [status, {
        description: code, headers: headers[status] ?? {}, content: json(z.strictObject({ code: z.literal(code) })),
      }]));
    return [path, { [method.toLowerCase()]: {
      operationId: action,
      "x-required-scope": scope,
      parameters: [
        ...(path.includes("{id}") ? [{ in: "path", name: "id", required: true, schema: z.toJSONSchema(writeId) }] : []),
        {
          in: "header", name: "Idempotency-Key", required: true, schema: z.toJSONSchema(idempotencyKey),
          description: "Reuse for the same target, JSON and condition only. Changed requests return 409 after a terminal result.",
        },
        ...(patch ? [{
          in: "header", name: "If-Match", required: true, schema: z.toJSONSchema(ifMatch),
          description: "One strong write ETag. For existing items or after 412, send an unconditional page or " +
            "records GET with Folio-Write-Target: <id>. Use Folio-Write-ETag from the response containing " +
            "that item, not the public projection ETag. Requires both read and write access.",
        }] : []),
      ],
      requestBody: { required: true, content: json(body) },
      responses: {
        [patch ? 200 : 201]: {
          description: patch ? "OK" : "Created",
          headers: { ETag: { required: true, schema: etag } }, content: json(result),
        },
        ...errors,
      },
    } }];
  }));
  return {
    openapi: "3.1.0",
    info: {
      title: "Folio Write API", version: "1.0.0",
      description: REQUESTS_PER_MINUTE + " requests per personal token per UTC minute. UTF-8 JSON up to " +
        MAX_BODY_BYTES + " bytes. No attachment properties or document replacement. Null clears a record cell.",
    },
    components: { securitySchemes: { personalToken: { type: "http", scheme: "bearer", bearerFormat: "Personal token" } } },
    security: [{ personalToken: [] }],
    paths,
  };
}
