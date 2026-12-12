import { z } from "zod";
import type { Device } from "../auth/devices";
import { CloudAuthError, type StoredSession, type SupabaseAuthPort } from "../auth/ports";
import { workspaceIdSchema } from "../contract";
import { failure, MAX_COMMIT_BYTES, parseSyncRequest } from "../protocol/contract";
import { boundedBody, parse, reject, Rejected } from "./boundary";
import { PrivateWorkspace, type Query } from "./postgres";
import { StorageRoutes, type StorageOptions } from "./storage";
import { SyncRoutes, type Access } from "./sync";

type Registration = Device & Pick<StoredSession, "accessToken" | "expiresAtMs"> & { csrf?: string };
type Invitation = { workspaceId: string; epoch: string; ownerId: string; newTestWorkspace: true };
export type ServerOptions = {
  enabled?: boolean;
  origin: string;
  invitations: readonly Invitation[];
  auth: Pick<SupabaseAuthPort, "getUser">;
  // Trusted login host maps the opaque cookie or native access token to one registered device.
  lookup: (key: string) => Promise<Registration | undefined>;
  query: Query;
  storage: StorageOptions;
  quotaExceeded?: (device: Device) => boolean;
};

function credentials(headers: Headers) {
  const authorization = headers.get("authorization");
  const cookies = (headers.get("cookie") ?? "").split(";").map(s => s.trim())
    .filter(s => s.split("=", 1)[0] === "__Host-folio-cloud");
  if (authorization !== null) {
    const match = /^Bearer ([\w.~-]+)$/.exec(authorization);
    if (!match || cookies.length) reject("reauthenticate");
    return { key: match[1], native: true };
  }
  const cookie = /^__Host-folio-cloud=([\w-]{43})$/.exec(cookies[0] ?? "");
  if (!cookie || cookies.length !== 1) reject("reauthenticate");
  return { key: cookie[1], native: false };
}

async function authorize(options: ServerOptions, invitations: Map<string, Invitation>, headers: Headers): Promise<Access> {
  const { key, native } = credentials(headers);
  const session = await options.lookup(key);
  if (!session || !session.accessToken || !Number.isSafeInteger(session.expiresAtMs)) reject("reauthenticate");
  const { userId, workspaceId, epoch, deviceId, accessToken, expiresAtMs, csrf } = session;
  if (native ? key !== accessToken || csrf !== undefined : !csrf || headers.get("x-folio-csrf") !== csrf)
    reject("forbidden");
  const invite = invitations.get(workspaceId);
  if (!invite || invite.ownerId !== userId) reject("forbidden");
  // Send one canonical UTF-8 percent-encoded header; Fetch trims spaces and rejects non-ByteStrings.
  if (invite.epoch !== epoch || headers.get("x-folio-epoch") !== encodeURIComponent(epoch)) reject("epoch_mismatch");
  const device = Object.freeze({ userId, workspaceId, epoch, deviceId });
  const db = new PrivateWorkspace(options.query, device);
  const check = async () => {
    if (Date.now() >= expiresAtMs) reject("reauthenticate");
    const user = await options.auth.getUser(accessToken);
    if (user?.id !== userId) reject("reauthenticate");
    const current = await options.lookup(key);
    if (!current || current.accessToken !== accessToken || current.expiresAtMs !== expiresAtMs ||
        current.deviceId !== deviceId || current.userId !== userId || current.workspaceId !== workspaceId ||
        current.epoch !== epoch || current.csrf !== csrf) reject("reauthenticate");
    const head = await db.head();
    if (Date.now() >= expiresAtMs) reject("reauthenticate");
    return head;
  };
  const writable = () => {
    if (options.quotaExceeded?.(device)) reject("quota_exceeded");
  };
  const head = await check();
  return { db, check, writable, expiresAtMs, head };
}

async function json(request: Request, limit: number) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    reject("invalid_request");
  const bytes = await (await boundedBody(request, limit)).arrayBuffer();
  return parse(() => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}

function response({ status, body }: { status: number; body: unknown }) {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin" };
  if (body instanceof Blob) return new Response(body, { status, headers: {
    ...headers, "Content-Type": "application/octet-stream", "Content-Disposition": "attachment",
  } });
  return Response.json(body, { status, headers });
}

/** Fetch handler only: the HTTPS host supplies the public URL, never a forwarded client header. */
export function createSupabaseServer(options: ServerOptions) {
  if (options.enabled !== true) return null;
  const { origin } = options;
  if (new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin)
    throw new Error("Expected an HTTPS origin");
  const invitations = new Map<string, Invitation>();
  for (const invite of options.invitations) {
    if (invite.newTestWorkspace !== true || invitations.has(invite.workspaceId) ||
        /[\\/\x00-\x1f\x7f]/.test(invite.workspaceId) || [".", ".."].includes(invite.workspaceId) ||
        /[\x00-\x1f\x7f]/.test(invite.epoch) ||
        !z.uuid().safeParse(invite.ownerId).success || !workspaceIdSchema.safeParse(invite.workspaceId).success ||
        !workspaceIdSchema.safeParse(invite.epoch).success) throw new Error("Invalid pilot invitation");
    invitations.set(invite.workspaceId, { ...invite });
  }
  const sync = new SyncRoutes();
  const storage = new StorageRoutes(origin, options.storage);

  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const { headers, method } = request;
      const site = headers.get("sec-fetch-site"), source = headers.get("origin");
      // Browsers omit Origin on same-origin GET. Never infer it from Host or Referer.
      if (url.origin !== origin || url.hash || (site !== null && site !== "same-origin") ||
          (source !== origin && !(source === null && method === "GET" && site === "same-origin")))
        reject("forbidden");
      const access = await authorize(options, invitations, headers);
      const { workspaceId, epoch } = access.db.scope;
      const path = request.url.slice(origin.length);
      const assets = "/v2/workspaces/" + encodeURIComponent(workspaceId) + "/assets/";
      let result;
      if (path.startsWith(assets)) {
        const route = path.slice(assets.length);
        result = method === "POST" && (route === "upload" || route === "download")
          ? await storage.issue(access, assets, route, await json(request, 8192))
          : await storage.redeem(access, route, request);
      } else {
        const body = method === "POST" ? { body: await json(request, MAX_COMMIT_BYTES) } : {};
        const req = parse(() => parseSyncRequest({ method, path, epoch, ...body }));
        if (req.workspaceId !== workspaceId) reject("forbidden");
        result = await sync.handle(access, req, asset => storage.requireVerified(access, asset));
      }
      await access.check();
      if ("deadline" in result && Date.now() >= result.deadline) reject("forbidden");
      return response(result);
    } catch (error) {
      if (error instanceof CloudAuthError && error.code === "reauthenticate")
        return response({ status: 401, body: { code: error.code, retryable: false } });
      return response(error instanceof Rejected ? error.response : failure("retryable"));
    }
  };
}
