import { createHash } from "node:crypto";
import {
  cursor, DEFAULT_LIMIT, failures, MAX_LIMIT, personalToken, REQUESTS_PER_MINUTE, resourceId, resources, routes,
  type ReadAudit, type ReadHost, type Resource,
} from "./contract";
import { projectRead, type ReadTarget } from "./read";

const paths = resources.map(resource => ({
  resource, pattern: new RegExp("^" + routes[resource].path.replace("{id}", "([^/]+)") + "$"),
}));

function parseTarget(resource: Resource, segment: string, query: URLSearchParams): ReadTarget | null {
  let id: string;
  try {
    id = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (!resourceId.safeParse(id).success) return null;
  for (const name of query.keys()) {
    if (resource !== "records" || (name !== "cursor" && name !== "limit") || query.getAll(name).length !== 1)
      return null;
  }
  const raw = query.get("limit") ?? String(DEFAULT_LIMIT);
  const next = query.get("cursor") ?? undefined;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > MAX_LIMIT || (next !== undefined && !cursor.safeParse(next).success))
    return null;
  return { resource, id, limit: Number(raw), cursor: next };
}

function failure(code: keyof typeof failures, headers: Record<string, string> = {}) {
  return Response.json({ code }, { status: failures[code], headers: { "Cache-Control": "no-store", ...headers } });
}

function success(body: string, condition: string | null) {
  const etag = '"' + createHash("sha256").update(body).digest("hex") + '"';
  const headers = { ETag: etag, "Cache-Control": "private, no-cache", Vary: "Authorization" };
  if (condition === "*" || condition?.split(",").some(tag => tag.trim().replace(/^W\//, "") === etag))
    return new Response(null, { status: 304, headers });
  return new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
}

async function read(host: ReadHost, request: Request, target: ReadTarget, event: ReadAudit) {
  const bearer = /^Bearer +([A-Za-z0-9._~-]{32,256})$/i.exec(request.headers.get("Authorization") ?? "");
  const digest = bearer && createHash("sha256").update(bearer[1]).digest("hex");
  const result = personalToken.safeParse(digest && await host.lookupToken(digest));
  const now = host.now?.() ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) return failure("unavailable");
  if (!result.success || result.data.revoked || result.data.expiresAt <= now)
    return failure("unauthorized", { "WWW-Authenticate": "Bearer" });

  const token = result.data;
  event.tokenId = token.tokenId;
  const minuteStart = now - now % 60_000;
  const count = await host.countRequest(token.tokenId, minuteStart);
  if (!Number.isSafeInteger(count) || count < 1) return failure("unavailable");
  if (count > REQUESTS_PER_MINUTE)
    return failure("rate_limited", { "Retry-After": String(Math.ceil((minuteStart + 60_000 - now) / 1000)) });

  const route = routes[target.resource];
  if (!token.scopes.includes(route.scope)) return failure("insufficient_scope");
  const access = await host.authorize(token);
  if (!access) return failure("not_found");
  const data = projectRead(target, token, access, host.cursorKey);
  if (typeof data === "string") return failure(data);
  return success(JSON.stringify(route.schema.parse(data)), request.headers.get("If-None-Match"));
}

/** Server adapter only; never registers a listener. A failed host hook cannot release a response body. */
export async function handlePublicRead(request: Request, host?: ReadHost | { enabled: false }): Promise<Response> {
  if (host?.enabled !== true) return failure("not_found");
  const url = new URL(request.url);
  for (const { resource, pattern } of paths) {
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    if (request.method !== "GET") return failure("method_not_allowed", { Allow: "GET" });
    const target = parseTarget(resource, match[1], url.searchParams);
    if (!target) return failure("invalid_request");
    const event: ReadAudit = { resource, tokenId: null, status: 503 };
    let response: Response;
    try {
      response = await read(host, request, target, event);
    } catch {
      response = failure("unavailable");
    }
    try {
      await host.audit({ ...event, status: response.status });
    } catch {
      return failure("unavailable");
    }
    return response;
  }
  return failure("not_found");
}
