import { decidePermission } from "../../collaboration/permissions";
import { databaseOperationSchema, pageOperationSchema, saveOperationSchema, type RecordPatch } from "../../shared/types";
import type { WriteAction, WriteCommand, WriteNode, WriteToken, WriteTransaction } from "./contract";

export type Input = { action: WriteAction; id: string; body: RecordPatch };

export async function authorize(tx: WriteTransaction, token: WriteToken, now: number, id: string) {
  const { context, policy, nodes } = tx;
  if (tx.epoch !== token.epoch || context.workspaceId !== token.workspaceId || context.actorId !== token.userId)
    return null;
  const decision = decidePermission(policy, { ...context, now }, { action: "edit", pageId: id }, { enabled: true });
  await tx.auditPermission(decision.audit);
  if (!decision.allowed) return null;

  // Verify the ACL hierarchy against the live command targets, including sub-record ownership.
  const parents = new Map(policy.pages.map(page => [page.id, page.parentId]));
  let current: string | null = id;
  while (current !== null) {
    const node = nodes.get(current);
    if (!node || parents.get(current) !== node.parentId) return null;
    if (node.kind === "record") {
      const parent = node.parentId && nodes.get(node.parentId);
      if (!parent || !(parent.kind === "database" && node.parentId === node.databasePageId ||
          parent.kind === "record" && parent.databasePageId === node.databasePageId)) return null;
    }
    current = node.parentId;
  }
  return nodes.get(id)!;
}

export function targetKind(action: WriteAction) {
  if (action === "createRecord") return "database";
  return action === "updateRecord" ? "record" : "page";
}

export function commandFor(input: Input, target: WriteNode, nodes: ReadonlyMap<string, WriteNode>,
  operationId: string, sessionId: string): WriteCommand | null {
  const { action, id, body: { title, values } } = input;
  const identity = { operationId, sessionId, seq: 1 };
  const revision = target.revision;
  if (action === "createPage") {
    return { type: "page:commit", operation: pageOperationSchema.parse({
      ...identity, command: { kind: "createPage", parentId: id, title },
    }) };
  }
  if (values) {
    const db = target.kind === "record" ? nodes.get(target.databasePageId) : target;
    if (db?.kind !== "database") return null;
    const properties = new Map(db.properties.map(property => [property.id, property]));
    for (const key of Object.keys(values)) {
      const property = properties.get(key);
      if (!property || property.type === "attachment") return null;
    }
  }
  if (action === "createRecord") {
    return { type: "database:commit", operation: databaseOperationSchema.parse({
      ...identity, command: { kind: "createRecord", databasePageId: id, revision, title, values: values ?? {} },
    }) };
  }
  return { type: "save:commit", operation: saveOperationSchema.parse({
    // A later revision in this token's lane can retire the previous full save snapshot.
    operationId, sessionId, seq: revision + 1, pageId: id,
    databasePageId: target.kind === "record" ? target.databasePageId : null,
    revision, patch: title === undefined ? {} : { title }, ...(values && { values }),
  }) };
}
