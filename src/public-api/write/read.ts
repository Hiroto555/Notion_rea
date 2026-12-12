import { personalToken, type AuthorizedRead, type PersonalToken, type ReadHost } from "../contract";
import { handlePublicRead } from "../handler";
import { writeId, writeToken, type WriteHost, type WriteToken } from "./contract";
import { writeETag } from "./handler";

export type CombinedReadHost = Omit<ReadHost, "lookupToken" | "authorize"> & Pick<WriteHost, "lookupToken"> & {
  // Intersect current token grants and edit ACLs in the same snapshot as the read.
  authorize: (token: PersonalToken) => Promise<(AuthorizedRead & { editableIds?: ReadonlySet<string> }) | null>;
};

/** Use for GET on a host sharing the write token store. Never grant a read scope from a write scope. */
export async function handlePublicReadWithWrites(request: Request, host?: CombinedReadHost | { enabled: false }) {
  if (host?.enabled !== true) return handlePublicRead(request);
  const target = writeId.safeParse(request.headers.get("Folio-Write-Target")).data;
  const path = new URL(request.url).pathname;
  const page = path.startsWith("/v1/pages/");
  const records = path.startsWith("/v1/databases/") && path.endsWith("/records");
  let scopes: WriteToken["scopes"] = [];
  let validator: string | undefined;
  const response = await handlePublicRead(request, {
    enabled: true, cursorKey: host.cursorKey, now: host.now?.bind(host),
    countRequest: host.countRequest.bind(host), audit: host.audit.bind(host),
    lookupToken: async digest => {
      const token = writeToken.safeParse(await host.lookupToken(digest));
      if (!token.success) return null;
      scopes = token.data.scopes;
      const read = scopes.filter(scope => personalToken.shape.scopes.element.safeParse(scope).success);
      return personalToken.parse({ ...token.data, scopes: read });
    },
    authorize: async token => {
      const access = await host.authorize(token);
      if (target && (page || records) && scopes.includes(page ? "pages:write" : "records:write") &&
          access?.editableIds?.has(target)) {
        const row = access.state.entities.find(item => item.kind === "pages" && item.id === target)?.value;
        if (row && "revision" in row) validator = writeETag(token, { id: target, revision: row.revision });
      }
      return access;
    },
  });
  if (page || records) response.headers.append("Vary", "Folio-Write-Target");
  if (target && validator && response.status === 200) {
    // A record outside the returned cursor window must not affect the response.
    const visible = page ? decodeURIComponent(path.slice("/v1/pages/".length)) === target
      : (await response.clone().json()).items.some((row: { id: string }) => row.id === target);
    if (visible) {
      response.headers.set("Folio-Write-ETag", validator);
      response.headers.set("Cache-Control", "no-store");
    }
  }
  return response;
}
