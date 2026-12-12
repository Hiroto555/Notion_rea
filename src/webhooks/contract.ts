import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const subscription = z.object({
  workspaceId: id, epoch: id, subscriptionId: id, endpoint: z.string().max(2048),
});
export type Subscription = Readonly<z.infer<typeof subscription>>;

export const metadata = z.strictObject({
  eventId: id,
  type: z.enum([
    "page.created", "page.updated", "page.trashed", "page.restored",
    "database.created", "database.updated", "database.trashed", "database.restored",
    "record.created", "record.updated", "record.trashed", "record.restored",
    "asset.committed", "asset.deleted",
  ]),
  targetId: id,
  version: z.int().positive(),
});
export type WebhookEvent = Readonly<z.infer<typeof metadata>>;

// The authority supplies this from the accepted mutation, never from request JSON.
export const committed = z.object({
  status: z.literal("SERVER_ACCEPTED"), workspaceId: id, epoch: id, ...metadata.shape,
});
export type WebhookCommit = z.infer<typeof committed>;

export type WebhookKeys = { current: Uint8Array; previous?: Uint8Array };
export type WebhookHost = Subscription & {
  enabled: true;
  // Check the current subscription (including endpoint), credentials, scope and target ACL
  // in one read. Return null on revocation; throw on transient unavailability.
  authorize: (destination: Subscription, event: WebhookEvent) => Promise<WebhookKeys | null>;
  now?: () => number;
};
