import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { PermissionPolicy } from "../src/collaboration/permissions";
import { commitDatabaseOperation } from "../src/persistence/database-operations";
import { Store } from "../src/persistence/store";
import { prepareDatabaseCreation } from "../src/shared/database-operation";
import { requestSchema, type Page } from "../src/shared/types";
import {
  MAX_BODY_BYTES, type WriteHost, type WriteNode, type WriteReceipt, type WriteToken, type WriteTransaction,
} from "../src/public-api/write/contract";
import { handlePublicWrite, writeETag } from "../src/public-api/write/handler";
import { r5Settings, r5Values } from "./fixtures/database-parity";

const bearer = randomBytes(32).toString("base64url");
const pages = "/v1/pages";
const records = "/v1/records";
const owner = { role: "owner", commenter: true } as const;
const editor = { role: "editor", commenter: false } as const;

function request(path: string, body: unknown, key = "key", match?: string, headers: Record<string, string> = {}) {
  return new Request("https://api.example.org" + path, {
    method: match === undefined ? "POST" : "PATCH",
    headers: {
      authorization: "Bearer " + bearer, "Content-Type": "application/json", "Idempotency-Key": key,
      ...(match && { "If-Match": match }), ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "folio-write-"));
  const store = new Store(join(dir, "workspace.sqlite"));
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const root = store.create(null);
  const database = commitDatabaseOperation(store, prepareDatabaseCreation("DB", root.id, {
    ...r5Settings, properties: [...r5Settings.properties, { id: "file", type: "attachment", name: "添付" }],
  })).page!;
  const token: WriteToken = {
    workspaceId: "ws", epoch: "epoch", userId: "user", tokenId: "pat", expiresAt: 100_000, revoked: false,
    scopes: ["pages:read", "records:read", "pages:write", "records:write"],
  };
  const context = { workspaceId: "ws", orgId: "org", actorId: "user", deviceId: "phone", generation: 1 };
  const policy: PermissionPolicy = {
    workspaceId: "ws", orgId: "org", generation: 1, pages: [],
    users: [
      { kind: "member", userId: "admin", organization: owner, workspace: owner, deviceIds: [] },
      { kind: "member", userId: "user", organization: editor, workspace: editor, deviceIds: ["phone"] },
    ],
  };
  const receipts = new Map<string, WriteReceipt>();
  const excluded = new Set<string>();
  const readOnly = new Set<string>();
  const auditPermission = vi.fn<WriteTransaction["auditPermission"]>(async () => {});
  const dispatch = vi.fn<WriteTransaction["dispatch"]>(async command => {
    const ack = store.handle(requestSchema.parse(command)) as { status: string; page: Page };
    if (ack.status === "rejected") return "rejected";
    if (ack.status !== "applied") throw new Error("unknown");
    return { id: ack.page.id, revision: ack.page.revision };
  });
  const audit = vi.fn<WriteHost["audit"]>(async () => {});
  const digest = createHash("sha256").update(bearer).digest("hex");
  let queue = Promise.resolve();
  const host: WriteHost = {
    enabled: true, now: () => 80_500, audit,
    lookupToken: vi.fn(async hash => hash === digest ? token : null),
    countRequest: vi.fn(async () => 1),
    transact: vi.fn<WriteHost["transact"]>((_, key, run) => {
      const response = queue.then(async () => {
        const nodes = new Map<string, WriteNode>();
        const snapshot = store.load();
        policy.pages = snapshot.pages.map(page => {
          const record = snapshot.records?.find(item => item.pageId === page.id);
          const parentId = record ? record.parentRecordId ?? record.databasePageId : page.parentId;
          const common = { parentId, revision: page.revision };
          if (page.deletedAt === null && !excluded.has(page.id)) {
            nodes.set(page.id, record ? { ...common, kind: "record", databasePageId: record.databasePageId }
              : page.database ? { ...common, kind: "database", properties: page.database.properties }
              : { ...common, kind: "page" });
          }
          return { id: page.id, parentId, limits: readOnly.has(page.id)
            ? [{ userId: "user", role: "viewer", commenter: true }] : [] };
        });
        return run({
          epoch: "epoch", policy, context, nodes, dispatch, auditPermission, receipt: receipts.get(key) ?? null,
          saveReceipt: async receipt => { receipts.set(key, receipt); },
        });
      });
      queue = response.then(() => {}, () => {});
      return response;
    }),
  };
  const send = (...args: Parameters<typeof request>) => handlePublicWrite(request(...args), host);
  const create = { title: "非公開", parentId: root.id };
  const rows = "/v1/databases/" + database.id + "/records";
  return { host, send, create, rows, store, root, database, token, policy, context, receipts, excluded, readOnly,
    dispatch, audit, auditPermission };
}

it("does not enable a listener, other versions, methods or delete routes", async () => {
  const { host, create } = setup();
  const req = request(pages, create);
  expect((await handlePublicWrite(req)).status).toBe(404);
  expect((await handlePublicWrite(req, { enabled: false })).status).toBe(404);
  expect((await handlePublicWrite(request("/v2/pages", create), host)).status).toBe(404);
  const denied = await handlePublicWrite(new Request(req, { method: "DELETE" }), host);
  expect(denied.status).toBe(405);
  expect(denied.headers.get("Allow")).toBe("POST");
  expect(host.lookupToken).not.toHaveBeenCalled();
});

it("runs page commands once on concurrent retries and replays the original revision, not the current one", async () => {
  const { send, create, root, store, host, dispatch, auditPermission, receipts } = setup();
  const [first, duplicate] = await Promise.all([
    send(pages, create), send(pages, { parentId: root.id, title: create.title }),
  ]);
  const { id } = await first.json();
  const etag = first.headers.get("ETag")!;
  expect(first.status).toBe(201);
  expect(duplicate.status).toBe(201);
  expect(await duplicate.json()).toEqual({ id, revision: 0 });
  expect(duplicate.headers.get("ETag")).toBe(etag);
  expect(first.headers.get("Cache-Control")).toBe("no-store");
  expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
  expect(store.get(id)).toMatchObject(create);
  expect(host.lookupToken).toHaveBeenCalledWith(createHash("sha256").update(bearer).digest("hex"));
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][0]).toMatchObject({
    type: "page:commit", operation: { command: { kind: "createPage", ...create } },
  });
  expect(auditPermission.mock.calls[0][0]).toMatchObject({
    command: { action: "edit", pageId: root.id }, decision: "allow",
  });

  const path = pages + "/" + id;
  const update = { title: "更新" };
  const patched = await send(path, update, "patch", etag);
  const next = patched.headers.get("ETag")!;
  expect(next).not.toBe(etag);
  expect(patched.status).toBe(200);
  expect(await patched.json()).toEqual({ id, revision: 1 });
  expect(store.get(id).title).toBe(update.title);
  const replay = await send(path, update, "patch", etag);
  expect(replay.headers.get("ETag")).toBe(next);
  expect(await replay.json()).toEqual({ id, revision: 1 });
  expect(await (await send(pages, create)).json()).toEqual({ id, revision: 0 });
  expect((await send(path, { title: "other" }, "patch", etag)).status).toBe(409);
  expect((await send(path, update, "patch", next)).status).toBe(409);
  expect((await send(pages, { ...create, parentId: id })).status).toBe(409);
  expect((await send(path, update, "key", next)).status).toBe(409);
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(JSON.stringify([...receipts])).not.toContain(create.title);
});

it("uses the database and save lanes for cells, clear, title and owner binding, never returning other fields", async () => {
  const { rows, send, store, database, dispatch } = setup();
  const create = { title: "行", values: r5Values };
  const response = await send(rows, create);
  expect(response.status).toBe(201);
  const { id } = await response.json();
  const tag = response.headers.get("ETag")!;
  expect(dispatch.mock.calls[0][0]).toMatchObject({ type: "database:commit", operation: {
    command: { kind: "createRecord", databasePageId: database.id, revision: database.revision, ...create },
  } });
  const path = records + "/" + id;
  const patch = { values: { note: null, done: true } };
  const result = await send(path, patch, "cells", tag);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ id, revision: 1 });
  expect(dispatch.mock.calls[1][0]).toMatchObject({ type: "save:commit", operation: {
    pageId: id, databasePageId: database.id, revision: 0, patch: {}, ...patch,
  } });
  const next = result.headers.get("ETag")!;
  expect((await send(path, { title: "stale" }, "rename", tag)).status).toBe(412);
  expect((await send(path, { title: "新" }, "rename", next)).status).toBe(200);
  expect(await (await send(rows, create)).json()).toEqual({ id, revision: 0 });
  expect(await (await send(path, patch, "cells", tag)).json()).toEqual({ id, revision: 1 });
  expect((await send(path, { values: { done: false } }, "cells", tag)).status).toBe(409);
  expect(store.load().records).toMatchObject([{ title: "新", revision: 2, values: { estimate: 3, done: true } }]);
  expect(store.load().records![0].values).not.toHaveProperty("note");
  const snapshots = store.db.prepare(`SELECT count(*) AS n FROM save_receipts
    WHERE json_extract(result_json,'$.pageId')=? AND json_type(result_json,'$.page')='object'`).get(id);
  expect(snapshots?.n).toBe(1);
  expect(dispatch).toHaveBeenCalledTimes(3);
});

it("requires a strong revision match and lets only one of two competing edits through", async () => {
  const { send, root, token, store, dispatch } = setup();
  const path = pages + "/" + root.id;
  const tag = writeETag(token, root);
  const patch = { title: "first" };
  expect((await send(path, patch, "a", "")).status).toBe(428);
  for (const condition of ["*", "invalid", tag + ", " + tag]) {
    expect((await send(path, patch, "a", condition)).status).toBe(400);
  }
  for (const condition of ['"wrong"', "W/" + tag, writeETag({ ...token, epoch: "old" }, root)]) {
    const failed = await send(path, patch, "a", condition);
    expect(failed.status).toBe(412);
    expect(failed.headers.get("ETag")).toBe(tag);
    expect(await failed.json()).toEqual({ code: "precondition_failed" });
  }
  expect(dispatch).not.toHaveBeenCalled();
  const results = await Promise.all([send(path, patch, "a", tag), send(path, { title: "second" }, "b", tag)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 412]);
  expect(store.get(root.id).revision).toBe(1);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("rechecks scope and inherited edit rights before replay, even on a newly restricted child", async () => {
  const { send, create, root, token, readOnly, excluded, auditPermission, dispatch } = setup();
  const { id } = await (await send(pages, create)).json();
  readOnly.add(id);
  expect((await send(pages, create)).status).toBe(404);
  expect(auditPermission.mock.calls.at(-1)![0]).toMatchObject({ decision: "deny", reason: "forbidden" });
  readOnly.clear();
  readOnly.add(root.id);
  const denied = await send(pages + "/" + id, { title: "no" }, "edit", '"wrong"');
  expect(denied.status).toBe(404);
  expect(denied.headers.has("ETag")).toBe(false);
  readOnly.clear();
  excluded.add(root.id);
  expect((await send(pages, create)).status).toBe(404);
  excluded.clear();
  token.scopes = ["pages:read", "records:write"];
  expect((await send(pages, create)).status).toBe(403);
  token.revoked = true;
  expect((await send(pages, create)).status).toBe(401);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("denies stale generation, inactive devices and wrong actor, workspace, epoch or resource class", async () => {
  const { send, create, token, context, policy, rows, database, root, dispatch, readOnly } = setup();
  for (const patch of [{ generation: 0 }, { deviceId: "old" }, { actorId: "admin" }, { workspaceId: "other" }]) {
    const before = { ...context };
    Object.assign(context, patch);
    expect((await send(pages, create)).status).toBe(404);
    Object.assign(context, before);
  }
  token.epoch = "old";
  expect((await send(pages, create)).status).toBe(404);
  token.epoch = "epoch";
  expect((await send(pages, { ...create, parentId: database.id })).status).toBe(404);
  expect((await send(records + "/" + root.id, { title: "no" }, "x", '"tag"')).status).toBe(404);
  readOnly.add(root.id);
  expect((await send(rows, { title: "no" })).status).toBe(404);
  readOnly.clear();
  policy.users.pop();
  expect((await send(pages, create)).status).toBe(404);
  expect(dispatch).not.toHaveBeenCalled();
});

it("enforces the matching scope on all routes before consulting the transaction", async () => {
  const { send, create, rows, token, host } = setup();
  token.scopes = ["pages:read", "records:write"];
  expect((await send(pages, create)).status).toBe(403);
  expect((await send(pages + "/id", {}, "k", '"etag"')).status).toBe(403);
  token.scopes = ["records:read", "pages:write"];
  expect((await send(rows, {})).status).toBe(403);
  expect((await send(records + "/id", {}, "k", '"etag"')).status).toBe(403);
  expect(host.transact).not.toHaveBeenCalled();
});

it("checks credentials, expiry at commit, shared rate limits and revocation under lock", async () => {
  const { send, create, token, host, dispatch } = setup();
  for (const authorization of ["", "Bearer short", "Basic " + bearer, "Bearer " + "x".repeat(42)]) {
    const response = await send(pages, create, "k", undefined, { authorization });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
  }
  token.expiresAt = 80_500;
  expect((await send(pages, create)).status).toBe(401);
  expect(host.countRequest).not.toHaveBeenCalled();
  token.expiresAt++;
  vi.mocked(host.countRequest).mockResolvedValueOnce(61);
  const limited = await send(pages, create);
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("40");
  expect(host.countRequest).toHaveBeenCalledWith("pat", 60_000);
  expect(host.transact).not.toHaveBeenCalled();
  vi.mocked(host.transact).mockResolvedValueOnce(null);
  expect((await send(pages, create)).status).toBe(401);
  host.now = vi.fn().mockReturnValueOnce(80_500).mockReturnValueOnce(80_501);
  expect((await send(pages, create)).status).toBe(401);
  expect(dispatch).not.toHaveBeenCalled();
});

it("bounds input, validates before dispatch, and does not permit whole documents or attachments", async () => {
  const { send, create, rows, dispatch } = setup();
  for (const key of ["", "one, two", "a".repeat(129)]) expect((await send(pages, create, key)).status).toBe(400);
  for (const body of ["{", null, [], {}, { title: "title" }, { ...create, title: "あ".repeat(501) },
    { ...create, userId: "admin" }, { ...create, doc: {} }, { ...create, title: "\ud800" }])
    expect((await send(pages, body)).status).toBe(400);
  expect((await send(pages + "?force=true", create)).status).toBe(400);
  expect((await send(pages, create, "key", undefined, { "If-Match": '"tag"' })).status).toBe(400);
  expect((await send(pages, create, "key", undefined, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await send(rows, { title: "row", values: { note: "あ".repeat(MAX_BODY_BYTES / 2) } })).status).toBe(413);
  for (const values of [{ done: null }, { foo: [] }, { file: "folio-asset://x" }, { unknown: 0 },
    JSON.parse('{"__proto__":1}'), Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [i, i]))])
    expect((await send(rows, { title: "row", values })).status).toBe(400);
  for (const body of [{}, { values: {} }, { revision: 1 }, { databasePageId: "x" }])
    expect((await send(records + "/id", body, "key", '"tag"')).status).toBe(400);
  expect((await send(pages + "/%2F", { title: "x" }, "key", '"tag"')).status).toBe(400);
  expect(dispatch).not.toHaveBeenCalled();
});

it("isolates keys by token and never exposes host failures or secret data in responses or audit", async () => {
  const { send, create, token, audit, dispatch, receipts, rows } = setup();
  audit.mockRejectedValueOnce(new Error("private"));
  expect((await send(pages, create)).status).toBe(503);
  expect((await send(pages, create)).status).toBe(201);
  expect(dispatch).toHaveBeenCalledTimes(1);
  token.tokenId = "another";
  expect((await send(pages, create)).status).toBe(201);
  expect(receipts.size).toBe(2);
  const invalid = { title: "x", values: { done: "wrong" } };
  const rejected = await send(rows, invalid, "reject");
  expect(rejected.status).toBe(422);
  expect(await rejected.json()).toEqual({ code: "command_rejected" });
  expect((await send(rows, invalid, "reject")).status).toBe(422);
  expect((await send(rows, { title: "x" }, "reject")).status).toBe(409);
  expect(dispatch).toHaveBeenCalledTimes(3);
  dispatch.mockRejectedValueOnce(new Error("private"));
  const unavailable = await send(pages, create, "failed");
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ code: "unavailable" });
  expect(receipts.size).toBe(3);
  expect(JSON.stringify(audit.mock.calls)).not.toContain(bearer);
  expect(JSON.stringify(audit.mock.calls)).not.toContain(create.title);
});
