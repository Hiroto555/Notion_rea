import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { initialCloudState } from "../src/cloud-sync/diff";
import type { WriteToken } from "../src/public-api/write/contract";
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
    state: initialCloudState({ workspaceId: token.workspaceId, epoch: token.epoch }, content),
  };
  const host: CombinedReadHost = {
    enabled: true, cursorKey: randomBytes(32), now: () => 500, lookupToken: async () => token,
    authorize: vi.fn(async () => access), countRequest: async () => 1, audit: async () => {},
  };
  const authorization = "Bearer " + randomBytes(32).toString("base64url");
  const get = (path: string) => handlePublicReadWithWrites(
    new Request("https://api.example.org" + path, { headers: { authorization } }), host);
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
