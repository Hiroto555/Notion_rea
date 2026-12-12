import { z } from "zod";
import type { PermissionAuditEvent, PermissionContext, PermissionPolicy } from "../../collaboration/permissions";
import type { Property, Request as AppRequest } from "../../shared/types";
import { failures, personalToken, type ReadHost } from "../contract";

export const MAX_BODY_BYTES = 64 * 1024;
export const writeId = z.string().regex(/^(?!__proto__$)[A-Za-z0-9_-]{1,128}$/);
export const idempotencyKey = z.string().regex(/^[A-Za-z0-9._~-]{1,128}$/);
export const ifMatch = z.string().regex(/^(?:W\/)?"[!#-~]*"$/);
export const result = z.strictObject({ id: writeId, revision: z.int().nonnegative() });
const title = z.string().max(500);
const cell = z.union([z.string(), z.number(), z.boolean()]);
const property = z.string().min(1).max(500).regex(/^(?!__proto__$)/);
const patchValues = z.record(property, cell.nullable())
  .refine(values => Object.keys(values).length > 0 && Object.keys(values).length <= 1000)
  .meta({ minProperties: 1, maxProperties: 1000 });

export const writeRoutes = {
  createPage: {
    path: "/v1/pages", method: "POST", scope: "pages:write",
    body: z.strictObject({ parentId: writeId, title }),
  },
  updatePage: {
    path: "/v1/pages/{id}", method: "PATCH", scope: "pages:write",
    body: z.strictObject({ title }),
  },
  createRecord: {
    path: "/v1/databases/{id}/records", method: "POST", scope: "records:write",
    body: z.strictObject({ title, values: z.record(property, cell)
      .refine(values => Object.keys(values).length <= 1000).meta({ maxProperties: 1000 }).optional() }),
  },
  updateRecord: {
    path: "/v1/records/{id}", method: "PATCH", scope: "records:write",
    body: z.strictObject({ title: title.optional(), values: patchValues.optional() })
      .refine(body => Object.keys(body).length > 0).meta({ minProperties: 1 }),
  },
} as const;
export type WriteAction = keyof typeof writeRoutes;
export const actions = Object.keys(writeRoutes) as WriteAction[];
export const writeFailures = {
  ...failures, idempotency_conflict: 409, precondition_failed: 412, payload_too_large: 413,
  unsupported_media_type: 415, command_rejected: 422, precondition_required: 428,
} as const;

export const writeToken = personalToken.extend({
  scopes: z.array(z.enum([...personalToken.shape.scopes.element.options, "pages:write", "records:write"])),
});
export type WriteToken = z.infer<typeof writeToken>;
export type WriteCommand = Extract<AppRequest, { type: "page:commit" | "database:commit" | "save:commit" }>;
export type WriteResult = z.infer<typeof result>;
export type WriteReceipt = { fingerprint: string; result: WriteResult | "rejected" };
export type WriteNode = { parentId: string | null; revision: number } & (
  | { kind: "page" }
  | { kind: "database"; properties: readonly Property[] }
  | { kind: "record"; databasePageId: string }
);

export type WriteTransaction = {
  epoch: string;
  policy: PermissionPolicy;
  context: Omit<PermissionContext, "now">;
  // Only live, token-granted targets and ancestors. Record parents are the parent record or database.
  nodes: ReadonlyMap<string, WriteNode>;
  auditPermission: (event: PermissionAuditEvent) => Promise<void>;
  receipt: WriteReceipt | null;
  // Dispatch through the normal command lane. Return only the committed ID and revision;
  // throw on an unknown outcome, and report a lost revision race separately.
  dispatch: (command: WriteCommand) => Promise<WriteResult | "conflict" | "rejected">;
  saveReceipt: (receipt: WriteReceipt) => Promise<void>;
};

export type WriteHost = Pick<ReadHost, "enabled" | "now" | "countRequest"> & {
  lookupToken: (digest: string) => Promise<WriteToken | null>;
  audit: (event: { action: WriteAction; tokenId: string | null; status: number }) => Promise<void>;
  // Serialize by operationId AND affected rows. Recheck token/grants under lock (null if revoked).
  // Commit command and receipt together before returning; roll back both on exceptions.
  transact: (token: WriteToken, operationId: string,
    run: (tx: WriteTransaction) => Promise<Response>) => Promise<Response | null>;
};
