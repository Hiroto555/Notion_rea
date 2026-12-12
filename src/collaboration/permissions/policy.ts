import type { Grant, Page, PermissionPolicy, Principal } from "./contract";

const rank = { viewer: 1, editor: 2, owner: 3 };
type Limit = Page["limits"][number];
type Rights = Grant | null;

function intersect(base: Rights, limit: Pick<Limit, "role" | "commenter"> | null): Rights {
  if (!base || !limit?.role) return null;
  return {
    role: rank[base.role] <= rank[limit.role] ? base.role : limit.role,
    commenter: base.commenter && limit.commenter,
  };
}

export function workspaceRights(user: Principal): Rights {
  return user.kind === "member" ? intersect(user.organization, user.workspace) : null;
}

export function canEdit(rights: Rights): boolean {
  return rights?.role === "editor" || rights?.role === "owner";
}

export function hasOwners(users: Principal[]): boolean {
  return users.some(user => user.kind === "member" && user.organization?.role === "owner")
    && users.some(user => workspaceRights(user)?.role === "owner");
}

export function indexPolicy(policy: PermissionPolicy) {
  const users = new Map(policy.users.map(user => [user.userId, user]));
  const pages = new Map(policy.pages.map(page => [page.id, page]));
  if (users.size !== policy.users.length || pages.size !== policy.pages.length || !hasOwners(policy.users)) return null;
  for (const user of policy.users) {
    if (user.kind === "guest" && user.roots.some(root => !pages.has(root))) return null;
    if (user.kind === "member" && !user.organization && user.workspace) return null;
  }

  const children = new Map<string | null, Page[]>();
  const limits = new Map<string, Map<string | null, Limit>>();
  for (const page of policy.pages) {
    const siblings = children.get(page.parentId) ?? [];
    siblings.push(page);
    children.set(page.parentId, siblings);
    const byUser = new Map(page.limits.map(limit => [limit.userId, limit]));
    if (byUser.size !== page.limits.length) return null;
    limits.set(page.id, byUser);
  }
  // Only a forest without missing parents or cycles reaches every page once.
  const order = [...children.get(null) ?? []];
  for (const page of order) {
    for (const child of children.get(page.id) ?? []) order.push(child);
  }
  if (order.length !== pages.size) return null;
  return { policy, users, pages, children, limits };
}

export type PolicyIndex = NonNullable<ReturnType<typeof indexPolicy>>;

export function pageRights(index: PolicyIndex, user: Principal) {
  const roots = new Set(user.kind === "guest" ? user.roots : []);
  const initial = user.kind === "guest" ? { role: user.role, commenter: user.commenter } : workspaceRights(user);
  // Outside a guest root, keep the ancestor ceiling but not the right to read.
  const cache = new Map<string | null, { ceiling: Rights; shared: boolean }>();
  cache.set(null, { ceiling: initial, shared: user.kind === "member" });

  return (id: string | null): Rights => {
    const path: Page[] = [];
    let current = id;
    while (current !== null && !cache.has(current)) {
      const page = index.pages.get(current);
      if (!page) return null;
      path.push(page);
      current = page.parentId;
    }
    let { ceiling, shared } = cache.get(current)!;
    for (const page of path.reverse()) {
      const limits = index.limits.get(page.id)!;
      for (const key of [null, user.userId]) {
        const limit = limits.get(key);
        if (limit) ceiling = intersect(ceiling, limit);
      }
      shared ||= roots.has(page.id);
      cache.set(page.id, { ceiling, shared });
    }
    return shared ? ceiling : null;
  };
}
