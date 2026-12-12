import { createHash, createHmac } from "node:crypto";
import { entityIndex, targetKey, validateCloudState, type CloudEntity } from "../cloud-sync/diff";
import { projectPublicPage } from "../publish/projection";
import { resourceId, type AuthorizedRead, type PersonalToken, type Resource } from "./contract";

export type ReadTarget = { resource: Resource; id: string; limit: number; cursor?: string };

function paginate(rows: { id: string; title: string }[], target: ReadTarget, token: PersonalToken,
  permissionVersion: number, key: Uint8Array) {
  if (key.byteLength < 32 || !Number.isSafeInteger(permissionVersion) || permissionVersion < 0)
    throw new Error("Invalid cursor configuration");
  // Bind continuation to visible ordering, not the global head (which tracks private edits too).
  const context = createHash("sha256").update(JSON.stringify([
    "records/v1", token.workspaceId, token.epoch, token.userId, token.tokenId, permissionVersion,
    target.id, rows.map(row => row.id),
  ])).digest();
  const after = (id: string) => createHmac("sha256", key).update(context).update(id).digest("base64url");
  let start = 0;
  if (target.cursor) {
    start = rows.findIndex(row => after(row.id) === target.cursor) + 1;
    if (!start || start === rows.length) return "invalid_request";
  }
  const end = start + target.limit;
  return { items: rows.slice(start, end), nextCursor: end < rows.length ? after(rows[end - 1].id) : null };
}

export function projectRead(target: ReadTarget, token: PersonalToken, access: AuthorizedRead, key: Uint8Array) {
  const { resource, id } = target;
  const state = validateCloudState(access.state);
  const { workspaceId, epoch, head } = state;
  if (workspaceId !== token.workspaceId || epoch !== token.epoch) return "not_found";
  const index = entityIndex(state.entities);
  const lookup = (kind: "pages" | "members" | "assets", id: string) => index.get(targetKey({ kind, id }));
  const page = (id: string) => {
    const row = lookup("pages", id)?.value;
    return row && "revision" in row ? row : null;
  };
  const visible = new Map<string, boolean>();
  function readable(id: string) {
    const path: string[] = [];
    let current: string | null = id;
    while (current !== null && !visible.has(current)) {
      const source = page(current);
      if (!source || source.deletedAt !== null || !access.pageIds.has(current)) break;
      path.push(current);
      const member: CloudEntity["value"] | undefined = lookup("members", current)?.value;
      current = member && "databasePageId" in member
        ? member.parentRecordId ?? member.databasePageId : source.parentId;
    }
    const result = current === null || visible.get(current) === true;
    for (const step of path) visible.set(step, result);
    return result;
  }

  if (resource === "asset") {
    const pin = access.assets.get(id);
    const asset = lookup("assets", id)?.value;
    if (!pin || !asset || !("sha256" in asset) || asset.sha256 !== pin.sha256 || !readable(pin.pageId))
      return "not_found";
    const projection = projectPublicPage(state, {
      enabled: true, workspaceId, epoch, head, pageId: pin.pageId, pageVersion: lookup("pages", pin.pageId)!.version,
      attachments: [{ id, sha256: pin.sha256 }],
    });
    const entry = projection?.manifest().attachments.find(item => item.id === id);
    return entry ? { id, mime: entry.mime, size: entry.size } : "not_found";
  }

  const source = page(id);
  if (!source || !readable(id)) return "not_found";
  if (resource === "page") {
    if (source.kind !== "page" || lookup("members", id)?.value) return "not_found";
    const projection = projectPublicPage(state, {
      enabled: true, workspaceId, epoch, head, pageId: id, pageVersion: lookup("pages", id)!.version,
    });
    return projection ? { id, ...projection.preview } : "not_found";
  }
  if (source.kind !== "database") return "not_found";
  if (resource === "database") return { id, title: source.title };

  const rows = state.entities.flatMap(({ kind, value }) => {
    if (kind !== "members" || !value || !("databasePageId" in value) || value.databasePageId !== id ||
        !resourceId.safeParse(value.pageId).success || !readable(value.pageId)) return [];
    return [{ id: value.pageId, position: value.position, title: page(value.pageId)!.title }];
  });
  rows.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return paginate(rows.map(({ id, title }) => ({ id, title })), target, token, access.permissionVersion, key);
}
