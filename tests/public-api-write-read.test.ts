import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { initialCloudState } from "../src/cloud-sync/diff";
import type { WriteToken } from "../src/public-api/write/contract";
import { writeETag } from "../src/public-api/write/handler";
import { handlePublicReadWithWrites, type CombinedReadHost } from "../src/public-api/write/read";
import { fixture } from "./fixtures/cloud-content";

function setup() {
  const { content } = fixture();
  const token: WriteToken = {
    workspaceId: "ws", epoch: "epoch", tokenId: "pat", userId: "user", expiresAt: 1000, revoked: false,
    scopes: ["pages:read", "pages:write", "records:read", "records:write"],
  };
  const access = {
    pageIds: new Set(content.pages.map(page => page.id)), permissionVersion: 1, assets: new Map(),
    editableIds: new Set(["root", "parent", "child"]),
    state: initialCloudState({ workspaceId: token.workspaceId, epoch: token.epoch }, content),
  };
  const host: CombinedReadHost = {
    enabled: true, cursorKey: randomBytes(32), now: () => 500, lookupToken: async () => token,
    authorize: vi.fn(async () => access), countRequest: async () => 1, audit: async () => {},
  };
  const authorization = "Bearer " + randomBytes(32).toString("base64url");
  const get = (path: string, target = "") => handlePublicReadWithWrites(
    new Request("https://api.example.org" + path, { headers: { authorization, "Folio-Write-Target": target } }), host);
  return { get, host, token, access };
}

it("projects valid combined tokens down to read scopes without granting new rights", async () => {
  const { get, host, token } = setup();
  const path = "/v1/pages/root";
  expect((await get(path)).status).toBe(200);
  expect(host.authorize).toHaveBeenCalledWith({ ...token, scopes: ["pages:read", "records:read"] });
  token.scopes = ["pages:write"];
  expect((await get(path)).status).toBe(403);
  token.scopes = ["pages:read", "unknown" as "pages:write"];
  expect((await get(path)).status).toBe(401);
  expect(host.authorize).toHaveBeenCalledTimes(1);
});

it("binds the write validator to the authorized GET snapshot, not the projected JSON", async () => {
  const { get, token, access } = setup();
  const path = "/v1/pages/root";
  const read = await get(path, "root");
  const tag = "Folio-Write-ETag";
  expect(read.headers.get(tag)).toBe(writeETag(token, { id: "root", revision: 2 }));
  expect(read.headers.get("Cache-Control")).toBe("no-store");
  expect(read.headers.get("Vary")).toContain("Folio-Write-Target");
  const row = access.state.entities.find(row => row.kind === "pages" && row.id === "root")!.value!;
  if (!("revision" in row)) throw new Error("Expected a page");
  row.revision++;
  const updated = await get(path, "root");
  expect(updated.headers.get("ETag")).toBe(read.headers.get("ETag"));
  expect(updated.headers.get(tag)).toBe(writeETag(token, { id: "root", revision: 3 }));
  expect((await get(path, "child")).headers.has(tag)).toBe(false);
  expect((await get(path)).headers.has(tag)).toBe(false);
  access.editableIds.delete("root");
  expect((await get(path, "root")).headers.has(tag)).toBe(false);
  access.editableIds.add("root");
  token.scopes = ["pages:read"];
  expect((await get(path, "root")).headers.has(tag)).toBe(false);
});

it("issues a per-record validator only on a visible page of results", async () => {
  const { get, token, access } = setup();
  const path = "/v1/databases/db/records";
  const tag = "Folio-Write-ETag";
  expect((await get(path, "child")).headers.get(tag)).toBe(writeETag(token, { id: "child", revision: 2 }));
  expect((await get(path + "?limit=1", "child")).headers.has(tag)).toBe(false);
  access.pageIds.delete("parent");
  expect((await get(path, "child")).headers.has(tag)).toBe(false);
});
