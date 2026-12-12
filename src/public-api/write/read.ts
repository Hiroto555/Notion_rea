import { personalToken, type ReadHost } from "../contract";
import { handlePublicRead } from "../handler";
import { writeToken, type WriteHost } from "./contract";

export type CombinedReadHost = Omit<ReadHost, "lookupToken"> & Pick<WriteHost, "lookupToken">;

/** Use for GET on a host sharing the write token store. Never grant a read scope from a write scope. */
export function handlePublicReadWithWrites(request: Request, host?: CombinedReadHost | { enabled: false }) {
  if (host?.enabled !== true) return handlePublicRead(request);
  return handlePublicRead(request, {
    ...host,
    lookupToken: async digest => {
      const token = writeToken.safeParse(await host.lookupToken(digest));
      if (!token.success) return null;
      const scopes = token.data.scopes.filter(scope => personalToken.shape.scopes.element.safeParse(scope).success);
      return personalToken.parse({ ...token.data, scopes });
    },
  });
}
