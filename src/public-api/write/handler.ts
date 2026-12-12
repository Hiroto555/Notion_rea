import { createHash } from "node:crypto";
import { canonical } from "../../collaboration/runtime/canonical";
import { REQUESTS_PER_MINUTE } from "../contract";
import { authorize, commandFor, targetKind, type Input } from "./command";
import {
  actions, idempotencyKey, ifMatch, MAX_BODY_BYTES, result, writeFailures, writeId, writeRoutes, writeToken,
  type WriteAction, type WriteHost, type WriteResult, type WriteToken, type WriteTransaction,
} from "./contract";

const paths = actions.map(action => ({
  action, pattern: new RegExp("^" + writeRoutes[action].path.replace("{id}", "([^/]+)") + "$"),
}));
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function failure(code: keyof typeof writeFailures, headers: Record<string, string> = {}) {
  return Response.json({ code }, { status: writeFailures[code], headers: { "Cache-Control": "no-store", ...headers } });
}

function unauthorized() {
  return failure("unauthorized", { "WWW-Authenticate": "Bearer" });
}

// Read projection validators can stay unchanged across private edits. Bind writes to the command revision.
export function writeETag(scope: Pick<WriteToken, "workspaceId" | "epoch">, value: WriteResult) {
  return '"' + digest(canonical(["write/v1", scope.workspaceId, scope.epoch, value.id, value.revision])) + '"';
}

async function parseBody(request: Request, action: WriteAction) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("Content-Type") ?? ""))
    return failure("unsupported_media_type");
  if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) return failure("payload_too_large");
  if (!request.body) return failure("invalid_request");

  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0, text = "";
    const reader = request.body.getReader();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_BODY_BYTES) return failure("payload_too_large");
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    const json = JSON.parse(text + decoder.decode(), (key, value) => {
      if (key === "__proto__") throw new Error("Invalid key");
      return value;
    });
    canonical(json);
    return writeRoutes[action].body.parse(json);
  } catch {
    return failure("invalid_request");
  }
}

type Attempt = Input & { operationId: string; sessionId: string; fingerprint: string; condition: string | null };

async function apply(tx: WriteTransaction, token: WriteToken, attempt: Attempt, now: number) {
  if (!Number.isSafeInteger(now) || now < 0) return failure("unavailable");
  if (token.expiresAt <= now) return unauthorized();
  const { action, id, fingerprint, operationId, condition } = attempt;
  const target = await authorize(tx, token, now, id);
  if (!target || target.kind !== targetKind(action)) return failure("not_found");
  const create = writeRoutes[action].method === "POST";
  const success = (value: WriteResult) => Response.json(value, {
    status: create ? 201 : 200, headers: { ETag: writeETag(token, value), "Cache-Control": "no-store" },
  });

  // A lost ACK must replay even when this very command advanced the revision.
  if (tx.receipt) {
    if (tx.receipt.fingerprint !== fingerprint) return failure("idempotency_conflict");
    if (tx.receipt.result === "rejected") return failure("command_rejected");
    const value = result.parse(tx.receipt.result);
    if (create) {
      const child = await authorize(tx, token, now, value.id);
      if (!child || child.parentId !== id || child.kind !== (action === "createPage" ? "page" : "record"))
        return failure("not_found");
    } else if (value.id !== id) {
      return failure("unavailable");
    }
    return success(value);
  }

  if (!create) {
    const current = writeETag(token, { id, revision: target.revision });
    if (condition !== current) return failure("precondition_failed", { ETag: current });
  }
  const command = commandFor(attempt, target, tx.nodes, operationId, attempt.sessionId);
  if (!command) return failure("invalid_request");
  const outcome = await tx.dispatch(command);
  if (outcome === "conflict") return failure(create ? "command_rejected" : "precondition_failed");
  if (outcome === "rejected") {
    // The command lane also persists terminal rejections against this operation ID.
    await tx.saveReceipt({ fingerprint, result: outcome });
    return failure("command_rejected");
  }
  const value = result.parse(outcome);
  if (create ? value.id === id || value.revision !== 0 : value.id !== id || value.revision !== target.revision + 1)
    throw new Error("Inconsistent command receipt");
  await tx.saveReceipt({ fingerprint, result: value });
  return success(value);
}

async function write(request: Request, host: WriteHost, action: WriteAction, segment: string | undefined,
  event: { tokenId: string | null }) {
  const bearer = /^Bearer +([A-Za-z0-9._~-]{32,256})$/i.exec(request.headers.get("Authorization") ?? "");
  const parsed = writeToken.safeParse(bearer && await host.lookupToken(digest(bearer[1])));
  const now = host.now?.() ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) return failure("unavailable");
  if (!parsed.success || parsed.data.revoked || parsed.data.expiresAt <= now) return unauthorized();
  const token = parsed.data;
  event.tokenId = token.tokenId;
  const minute = now - now % 60_000;
  const count = await host.countRequest(token.tokenId, minute);
  if (!Number.isSafeInteger(count) || count < 1) return failure("unavailable");
  if (count > REQUESTS_PER_MINUTE)
    return failure("rate_limited", { "Retry-After": String(Math.ceil((minute + 60_000 - now) / 1000)) });

  const route = writeRoutes[action];
  if (!token.scopes.includes(route.scope)) return failure("insufficient_scope");
  const key = idempotencyKey.safeParse(request.headers.get("Idempotency-Key"));
  if (!key.success) return failure("invalid_request");
  const condition = request.headers.get("If-Match");
  if (route.method === "PATCH" && condition === null) return failure("precondition_required");
  if (condition !== null && (route.method !== "PATCH" || !ifMatch.safeParse(condition).success))
    return failure("invalid_request");
  const body = await parseBody(request, action);
  if (body instanceof Response) return body;
  let id: string;
  try {
    id = writeId.parse("parentId" in body ? body.parentId : decodeURIComponent(segment ?? ""));
  } catch {
    return failure("invalid_request");
  }
  const sessionId = digest(canonical(["write/v1", token.workspaceId, token.epoch, token.userId, token.tokenId]));
  const operationId = digest(canonical([sessionId, key.data]));
  const fingerprint = digest(canonical([operationId, action, id, condition, body]));
  return await host.transact(token, operationId, tx =>
    apply(tx, token, { action, id, body, operationId, sessionId, fingerprint, condition }, host.now?.() ?? Date.now())) ?? unauthorized();
}

/** Server adapter only. No listener, storage or credentials are configured by default. */
export async function handlePublicWrite(request: Request, host?: WriteHost | { enabled: false }): Promise<Response> {
  if (host?.enabled !== true) return failure("not_found");
  const url = new URL(request.url);
  for (const { action, pattern } of paths) {
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    const { method } = writeRoutes[action];
    if (request.method !== method) return failure("method_not_allowed", { Allow: method });
    const event = { action, tokenId: null as string | null };
    let response: Response;
    try {
      response = url.search ? failure("invalid_request") : await write(request, host, action, match[1], event);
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
