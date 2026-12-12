import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const counter = z.number().int().nonnegative();
const role = z.enum(["viewer", "editor", "owner"]);
const grant = z.strictObject({ role, commenter: z.boolean() });
const identity = { userId: id, deviceIds: z.array(id) };
const member = z.strictObject({
  ...identity, kind: z.literal("member"),
  organization: grant.nullable(), workspace: grant.nullable(),
});
const guest = z.strictObject({
  ...identity, kind: z.literal("guest"),
  roots: z.array(id).min(1),
  role: z.enum(["viewer", "editor"]), commenter: z.boolean(),
  acceptedAt: counter.nullable(), expiresAt: counter,
});
const page = z.strictObject({
  id, parentId: id.nullable(),
  limits: z.array(z.strictObject({
    userId: id.nullable(), role: role.nullable(), commenter: z.boolean(),
  })),
});

const scope = { orgId: id, workspaceId: id, generation: counter };
export const policySchema = z.strictObject({
  ...scope, users: z.array(z.discriminatedUnion("kind", [member, guest])), pages: z.array(page),
});
export const contextSchema = z.strictObject({
  ...scope, actorId: id, deviceId: id, now: counter,
});

const surface = z.enum([
  "page", "search", "title", "count", "backlink", "rollup", "attachment", "version", "cursor", "event",
]);
export const commandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read"), surface, pageIds: z.array(id).min(1) }),
  z.strictObject({ action: z.enum(["comment", "edit", "manage"]), pageId: id }),
  z.strictObject({ action: z.enum(["restore", "publish"]), pageId: id, versionId: id }),
  z.strictObject({ action: z.literal("move"), pageId: id, parentId: id.nullable() }),
  z.strictObject({
    action: z.literal("changeRole"), scope: z.enum(["organization", "workspace"]),
    userId: id, grant: grant.nullable(),
  }),
]);

export type PermissionPolicy = z.infer<typeof policySchema>;
export type PermissionContext = z.infer<typeof contextSchema>;
export type PermissionCommand = z.infer<typeof commandSchema>;
export type Grant = z.infer<typeof grant>;
export type Principal = PermissionPolicy["users"][number];
export type Page = PermissionPolicy["pages"][number];
