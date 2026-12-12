import { createHash, randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { initialCloudState } from "../src/cloud-sync/diff";
import type { PersonalToken, ReadAudit, ReadHost } from "../src/public-api/contract";
import { handlePublicRead } from "../src/public-api/handler";
import { fileId, fixture } from "./fixtures/cloud-content";

const bearer = randomBytes(32).toString("base64url");
const authorization = "Bearer " + bearer;
const identity = { workspaceId: "PRIVATE-workspace", epoch: "PRIVATE-epoch" };
const records = "/v1/databases/db/records";
const asset = "/v1/assets/" + fileId;
const paths = ["/v1/pages/root", "/v1/databases/db", records, asset];

function request(path: string, headers: Record<string, string> = {}, method = "GET") {
  return new Request("https://api.example.org" + path, { method, headers: { authorization, ...headers } });
}

function setup() {
  const { content } = fixture();
  const file = content.assets[0];
  file.name = "PRIVATE-name.txt";
  content.pages[0].doc.content!.push(
    { type: "paragraph", content: [
      { type: "text", text: "PRIVATE-target", marks: [{ type: "link", attrs: { href: "folio-page://db" } }] },
      { type: "text", text: file.name, marks: [{ type: "link", attrs: { href: "folio-asset://" + fileId } }] },
    ] },
    { type: "callout", content: [
      { type: "paragraph", content: [{ type: "text", text: "PRIVATE [SYNC:id]" }] },
      { type: "paragraph", content: [{ type: "text", text: "PRIVATE-expansion" }] },
    ] },
  );
  content.pageMetadata.push({ pageId: "root", tags: ["PRIVATE-tag"], comments: [
    { id: "c", pageId: "root", body: "PRIVATE-comment", createdAt: 1, resolved: false, replies: [] },
  ] });
  const token: PersonalToken = {
    ...identity, tokenId: "pat", userId: "PRIVATE-owner", expiresAt: 300_000, revoked: false,
    scopes: ["pages:read", "databases:read", "records:read", "assets:read"],
  };
  const access = {
    permissionVersion: 1, pageIds: new Set(content.pages.map(row => row.id)),
    assets: new Map([[fileId, { pageId: "root", sha256: file.sha256 }]]),
  };
  const digest = createHash("sha256").update(bearer).digest("hex");
  const events: ReadAudit[] = [];
  const host: ReadHost = {
    enabled: true, cursorKey: randomBytes(32), now: () => 80_500,
    lookupToken: vi.fn(async key => key === digest ? token : null),
    countRequest: vi.fn(async () => 1),
    authorize: vi.fn(async () => ({ ...access, state: initialCloudState(identity, content) })),
    audit: async event => { events.push(event); },
  };
  const get = (path: string, headers?: Record<string, string>) => handlePublicRead(request(path, headers), host);
  return { content, token, access, host, events, get };
}

it("stays off without explicit opt-in and has no write or version fallback", async () => {
  const { host } = setup();
  const req = request(paths[0]);
  expect((await handlePublicRead(req)).status).toBe(404);
  expect((await handlePublicRead(req, { ...host, enabled: false })).status).toBe(404);
  expect((await handlePublicRead(request("/v2/pages/root"), host)).status).toBe(404);
  const post = await handlePublicRead(request(paths[0], {}, "POST"), host);
  expect(post.status).toBe(405);
  expect(post.headers.get("allow")).toBe("GET");
  expect(host.lookupToken).not.toHaveBeenCalled();
});

it("locks the v1 JSON shapes to public text, summaries and explicitly pinned metadata", async () => {
  const { get, content } = setup();
  const expected = [
    { id: "root", title: "root", blocks: [{ type: "paragraph", text: "本文" }] },
    { id: "db", title: "db" },
    { items: [{ id: "parent", title: "parent" }, { id: "child", title: "child" }], nextCursor: null },
    { id: fileId, size: content.assets[0].size, mime: "application/octet-stream" },
  ];
  for (const [index, path] of paths.entries()) {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expected[index]);
  }
  for (const path of ["/v1/pages/db", "/v1/pages/parent", "/v1/databases/root", "/v1/pages/missing"])
    expect((await get(path)).status).toBe(404);
});

it.each(paths)("revalidates access before wildcard, list and weak If-None-Match for %s", async path => {
  const { get, token, content, access, events } = setup();
  const res = await get(path);
  const etag = res.headers.get("etag")!;
  expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
  expect(res.headers.get("cache-control")).toBe("private, no-cache");
  expect((await get(path, { "If-None-Match": '"different"' })).status).toBe(200);
  content.pageMetadata[0].tags = ["OTHER"];
  for (const value of [etag, '"other", W/' + etag, "*"]) {
    const cached = await get(path, { "If-None-Match": value });
    expect(cached.status).toBe(304);
    expect(cached.body).toBeNull();
    expect(cached.headers.get("etag")).toBe(etag);
  }
  access.pageIds.delete("root");
  expect((await get(path, { "If-None-Match": etag })).status).toBe(404);
  access.pageIds.add("root");
  token.scopes = token.scopes.filter((_, index) => index !== paths.indexOf(path));
  expect((await get(path, { "If-None-Match": "*" })).status).toBe(403);
  token.revoked = true;
  expect((await get(path, { "If-None-Match": etag })).status).toBe(401);
  expect(events.map(event => event.status)).toEqual([200, 200, 304, 304, 304, 404, 403, 401]);
  expect(JSON.stringify(events)).not.toContain(bearer);
  expect(JSON.stringify(events)).not.toContain("PRIVATE");
});

it("changes validators on visible edits, never on a hidden record", async () => {
  const { get, access, content } = setup();
  access.pageIds.delete("child");
  const tag = (await get(records)).headers.get("etag")!;
  content.pages[3].title = "PRIVATE";
  const headers = { "If-None-Match": tag };
  expect((await get(records, headers)).status).toBe(304);
  content.pages[2].title = "visible";
  const result = await get(records, headers);
  expect(result.status).toBe(200);
  expect(result.headers.get("etag")).not.toBe(tag);
  expect(await result.json()).toEqual({ items: [{ id: "parent", title: "visible" }], nextCursor: null });
});

it("rejects missing, ambiguous, unknown and expired tokens without reading the workspace", async () => {
  const { get, token, host } = setup();
  for (const value of ["", "Basic " + bearer, authorization + ", " + authorization, "Bearer " + "a".repeat(42)]) {
    const result = await get(paths[0], { authorization: value });
    expect(result.status).toBe(401);
    expect(result.headers.get("www-authenticate")).toBe("Bearer");
  }
  token.expiresAt = 80_500;
  expect((await get(paths[0])).status).toBe(401);
  expect(host.countRequest).not.toHaveBeenCalled();
  expect(host.authorize).not.toHaveBeenCalled();
});

it("does not cross workspace, epoch or trash boundaries", async () => {
  const { get, content, token } = setup();
  for (const key of ["workspaceId", "epoch"] as const) {
    token[key] = "other";
    expect((await get(paths[0])).status).toBe(404);
    token[key] = identity[key];
  }
  content.pages[2].deletedAt = 0;
  expect(await (await get(records)).json()).toEqual({ items: [], nextCursor: null });
  content.pages[0].deletedAt = 0;
  for (const path of paths) expect((await get(path)).status).toBe(404);
});

it("requires a live pin and a visible projected reference, not history or a private cell", async () => {
  const { access, content, get } = setup();
  const pin = access.assets.get(fileId)!;
  access.assets.clear();
  expect((await get(asset)).status).toBe(404);
  access.assets.set(fileId, { ...pin, sha256: "c".repeat(64) });
  expect((await get(asset)).status).toBe(404);
  access.assets.set(fileId, pin);
  content.pages[0].doc.content!.splice(1, 1);
  expect((await get(asset)).status).toBe(404);
});

it("shares a fixed per-token UTC window across endpoints including conditional reads", async () => {
  const { host, get } = setup();
  let count = 59;
  host.countRequest = vi.fn(async () => ++count);
  expect((await get(paths[0])).status).toBe(200);
  const res = await get(asset, { "If-None-Match": "*" });
  expect(host.countRequest).toHaveBeenLastCalledWith("pat", 60_000);
  expect(res.status).toBe(429);
  expect(res.headers.get("retry-after")).toBe("40");
  expect(host.authorize).toHaveBeenCalledTimes(1);
  host.now = () => 120_000;
  count = 0;
  expect((await get(asset)).status).toBe(200);
  expect(host.countRequest).toHaveBeenLastCalledWith("pat", 120_000);
});

it.each(["lookupToken", "countRequest", "authorize", "audit"] as const)("fails closed on %s errors", async hook => {
  const { host, get } = setup();
  host[hook] = async () => { throw new Error("PRIVATE"); };
  const res = await get(paths[0]);
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({ code: "unavailable" });
});

it("rejects ambiguous inputs and unauthorised expansions before reading data", async () => {
  const { get, host } = setup();
  for (const query of ["limit=0", "limit=101", "limit=01", "limit=1.1", "limit=1&limit=2",
    "cursor=", "cursor=1", "include=values", "workspaceId=x"]) {
    expect((await get(records + "?" + query)).status).toBe(400);
  }
  for (const suffix of ["root?cursor=x", "%2F", "%00", "%zz", "%5C", "root?token=secret"])
    expect((await get("/v1/pages/" + suffix)).status).toBe(400);
  expect(host.authorize).not.toHaveBeenCalled();
});

it("binds opaque continuations to current permission version, token, DB and visible order", async () => {
  const { get, token, access, content } = setup();
  content.pages.push({ ...content.pages[1], id: "other" });
  content.databases.push({ pageId: "other", formulas: [], relations: { relations: [], links: {}, rollups: [] } });
  access.pageIds.add("other");
  const first = await get(records + "?limit=1");
  const { items, nextCursor } = await first.json();
  expect(items).toEqual([{ id: "parent", title: "parent" }]);
  expect(nextCursor).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  const after = "?cursor=" + nextCursor;
  expect(await (await get(records + after)).json()).toEqual({
    items: [{ id: "child", title: "child" }], nextCursor: null,
  });
  expect((await get(records + after.replace(/.$/, char => char === "a" ? "b" : "a"))).status).toBe(400);
  expect((await get("/v1/databases/other/records" + after)).status).toBe(400);
  token.tokenId = "other";
  expect((await get(records + after)).status).toBe(400);
  token.tokenId = "pat";
  access.permissionVersion++;
  expect((await get(records + after)).status).toBe(400);
  access.permissionVersion--;
  content.members[1].position = 1;
  expect((await get(records + after)).status).toBe(400);
  access.pageIds.delete("db");
  expect((await get(records + after)).status).toBe(404);
});

it("pages only visible IDs with stable ties and no duplicates across full and partial pages", async () => {
  const { content, access, get } = setup();
  access.pageIds.delete("parent");
  expect(await (await get(records)).json()).toEqual({ items: [], nextCursor: null });
  const ids = Array.from({ length: 202 }, (_, i) => "record-" + String(i).padStart(3, "0"));
  for (const id of [...ids].reverse()) {
    content.pages.push({ ...content.pages[2], id, title: id });
    content.members.push({ ...content.members[0], pageId: id });
    access.pageIds.add(id);
  }
  const first = await (await get(records)).json();
  expect(first.items).toHaveLength(25);
  let path = records + "?limit=100";
  for (const size of [100, 100, 2]) {
    const { items, nextCursor } = await (await get(path)).json();
    expect(items.map((item: { id: string }) => item.id)).toEqual(ids.splice(0, size));
    path = records + "?limit=100&cursor=" + nextCursor;
    if (size === 2) expect(nextCursor).toBeNull();
  }
});
