import { z } from "zod";
import type { CloudState } from "../cloud-sync/diff";

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
export const REQUESTS_PER_MINUTE = 60;

export const resourceId = z.string().min(1).max(500).regex(/^(?!\.{1,2}$)(?!__proto__$)(?=.*\S)[^/\\\x00-\x1f\x7f]+$/);
export const cursor = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const summary = z.strictObject({ id: resourceId, title: z.string() });
const page = summary.extend({
  blocks: z.array(z.strictObject({ type: z.enum(["paragraph", "heading", "codeBlock"]), text: z.string() })),
});
const records = z.strictObject({ items: z.array(summary).max(MAX_LIMIT), nextCursor: cursor.nullable() });
const asset = z.strictObject({ id: z.uuid(), mime: z.string(), size: z.int().nonnegative() });

export const routes = {
  page: { path: "/v1/pages/{id}", scope: "pages:read", schema: page },
  database: { path: "/v1/databases/{id}", scope: "databases:read", schema: summary },
  records: { path: "/v1/databases/{id}/records", scope: "records:read", schema: records },
  asset: { path: "/v1/assets/{id}", scope: "assets:read", schema: asset },
} as const;
export type Resource = keyof typeof routes;
export const resources = Object.keys(routes) as Resource[];
export const failures = {
  invalid_request: 400, unauthorized: 401, insufficient_scope: 403, not_found: 404,
  method_not_allowed: 405, rate_limited: 429, unavailable: 503,
} as const;

const id = z.string().min(1).max(500);
export const personalToken = z.strictObject({
  tokenId: id, userId: id, workspaceId: id, epoch: id,
  scopes: z.array(z.enum(resources.map(key => routes[key].scope))),
  expiresAt: z.int().positive(), revoked: z.boolean(),
});
export type PersonalToken = z.infer<typeof personalToken>;

export type AuthorizedRead = {
  state: CloudState;
  permissionVersion: number;
  pageIds: ReadonlySet<string>;
  assets: ReadonlyMap<string, { pageId: string; sha256: string }>;
};

export type ReadAudit = {
  resource: Resource;
  tokenId: string | null;
  status: number;
};

export type ReadHost = {
  enabled: true;
  cursorKey: Uint8Array;
  now?: () => number;
  // Only the SHA-256 hex digest crosses the token store boundary. Times are Unix milliseconds.
  lookupToken: (digest: string) => Promise<PersonalToken | null>;
  // Atomically increment and return the count across all routes in this UTC minute.
  countRequest: (tokenId: string, minuteStart: number) => Promise<number>;
  // Recheck the token and intersect its grants with current ACLs in the same committed read.
  // Include readable ancestors and only explicitly pinned assets. Bump permissionVersion on changes.
  authorize: (token: PersonalToken) => Promise<AuthorizedRead | null>;
  audit: (event: ReadAudit) => Promise<void>;
};
