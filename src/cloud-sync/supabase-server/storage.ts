import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { canonical } from "../../collaboration/runtime/canonical";
import { AssetInputError, verifyAsset } from "../../platform/web/attachments";
import { ATTACHMENT_MAX_BYTES } from "../../shared/assets";
import { normalizeAttachment, type Attachment } from "../transfers/transfer";
import { boundedBody, parse, reject } from "./boundary";
import type { Access } from "./sync";

const lifetimeSeconds = 60;
type StorageError = { statusCode?: number | string; code?: string } | null;
export type StorageOptions = {
  origin: string;
  bucketName: string;
  // Server-only supabase.storage.from(bucketName), private and insert-only for this writer.
  bucket: {
    upload(path: string, data: Blob, options: { upsert: false; contentType: string }): Promise<{ error: StorageError }>;
    createSignedUrl(path: string, expiresIn: number): Promise<{
      data: { signedUrl: string } | null; error: StorageError;
    }>;
  };
  fetch: typeof fetch;
};

function metadata(input: Attachment) {
  if (typeof input?.size === "number" && input.size > ATTACHMENT_MAX_BYTES) reject("payload_too_large");
  const asset = parse(() => normalizeAttachment(input));
  // PostgreSQL UUID keys are case insensitive, unlike cloud entity IDs.
  if (asset.id !== asset.id.toLowerCase()) reject("invalid_request");
  return asset;
}

function objectPath({ db }: Access, asset: Attachment) {
  const namespace = createHash("sha256").update(canonical([db.device.userId, db.scope])).digest("hex");
  return namespace + "/" + asset.id + "/" + asset.sha256;
}

function live(deadline: number) {
  if (Date.now() >= deadline) reject("forbidden");
}

async function verifiedBytes(asset: Attachment, bytes: Blob) {
  const blob = bytes.slice(0, bytes.size, asset.mime);
  try {
    await verifyAsset({ ...asset, blob }, asset.id);
    return blob;
  } catch (error) {
    if (error instanceof AssetInputError) reject("invalid_request");
    throw error;
  }
}

// Keep provider URLs server-side: a direct bearer URL would outlive device revocation.
// A restart invalidates outstanding same-origin grants; reissue against the immutable object.
export class StorageRoutes {
  readonly #secret = randomBytes(32);

  constructor(private readonly origin: string, private readonly storage: StorageOptions) {
    const url = new URL(storage.origin);
    if (url.protocol !== "https:" || url.origin !== storage.origin || !/^[\w-]+$/.test(storage.bucketName))
      throw new Error("Expected a private HTTPS Storage bucket");
  }

  private sign(access: Access, method: string, payload: string) {
    return createHmac("sha256", this.#secret).update(canonical([access.db.device, method, payload])).digest();
  }

  private async read(access: Access, asset: Attachment, deadline: number) {
    live(deadline);
    const path = objectPath(access, asset);
    const { data, error } = await this.storage.bucket.createSignedUrl(path, lifetimeSeconds);
    if (error || !data) reject("retryable");
    const url = new URL(data.signedUrl);
    if (url.origin !== this.storage.origin || url.username || url.password || url.hash ||
        url.pathname !== "/storage/v1/object/sign/" + this.storage.bucketName + "/" + path ||
        !url.searchParams.get("token")) reject("retryable");
    live(deadline);
    const response = await this.storage.fetch(url, { redirect: "error", credentials: "omit", cache: "no-store" });
    if (response.status !== 200 || response.redirected) reject("retryable");
    const blob = await verifiedBytes(asset, await boundedBody(response, asset.size));
    live(deadline);
    return blob;
  }

  async requireVerified(access: Access, input: Attachment) {
    const asset = metadata(input);
    if (!await access.db.verified(asset)) reject("invalid_request");
    // The inventory stores size and hash, not MIME. Check any new image claim against bytes.
    if (asset.mime !== "application/octet-stream") await this.read(access, asset, access.expiresAtMs);
  }

  async issue(access: Access, root: string, action: "upload" | "download", input: Attachment) {
    const asset = metadata(input);
    const exists = await access.db.verified(asset);
    if (action === "download" && !exists) reject("invalid_request");
    if (action === "upload" && !exists) access.writable();
    const method = action === "upload" ? "PUT" : "GET";
    const expiresAt = Math.min(access.expiresAtMs, Date.now() + lifetimeSeconds * 1000);
    const { id, size, mime, sha256 } = asset;
    const payload = Buffer.from(JSON.stringify({ id, size, mime, sha256, expiresAt })).toString("base64url");
    const signature = this.sign(access, method, payload).toString("base64url");
    return { status: 200, deadline: expiresAt,
      body: { method, url: this.origin + root + payload + "." + signature, expiresAt } };
  }

  async redeem(access: Access, route: string, request: Request) {
    const match = /^([\w-]{1,1024})\.([\w-]{43})$/.exec(route);
    if (!match || !["GET", "PUT"].includes(request.method)) reject("invalid_request");
    const [, payload, signature] = match;
    const expected = this.sign(access, request.method, payload).toString("base64url");
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) reject("forbidden");
    const { expiresAt, ...fields } = JSON.parse(Buffer.from(payload, "base64url").toString());
    live(expiresAt);
    const asset = metadata({ ...fields, name: "attachment" });
    const exists = await access.db.verified(asset);
    if (request.method === "GET") {
      if (!exists) reject("invalid_request");
      return { status: 200, deadline: expiresAt, body: await this.read(access, asset, expiresAt) };
    }

    const blob = await verifiedBytes(asset, await boundedBody(request, asset.size));
    await access.check();
    live(expiresAt);
    if (!exists) {
      access.writable();
      const { error } = await this.storage.bucket.upload(objectPath(access, asset), blob,
        { upsert: false, contentType: "application/octet-stream" });
      // A previous PUT may have succeeded without a reply. Never upsert, always read back.
      if (error && error.code !== "Duplicate" && Number(error.statusCode) !== 409) {
        if (Number(error.statusCode) === 507) reject("quota_exceeded");
        reject("retryable");
      }
    }
    await this.read(access, asset, expiresAt);
    if (!exists) {
      await access.check();
      live(expiresAt);
      access.writable();
      await access.db.publish(asset, expiresAt);
    }
    return { status: 200, deadline: expiresAt,
      body: { id: asset.id, size: asset.size, sha256: asset.sha256, state: "committed" } };
  }
}
