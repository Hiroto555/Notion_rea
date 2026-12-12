import { canonical } from "../collaboration/runtime/canonical";
import { canonicalOperation } from "../shared/save-contract";
import { MAX_ENTITY_BYTES, type CloudContent } from "./contract";
import {
  applyCloudChange, entityIndex, initialCloudState, operation, operationKey, targetKey,
  type CloudChange, type CloudOperation, type CloudScope, type CloudState, type OperationKey,
} from "./diff";

export type CloudReceipt =
  | { status: "applied"; sequence: number }
  | { status: "conflict"; proposal: CloudOperation; concurrent: CloudChange[] };

// Derived from the validated before/after rows, never from a client-supplied read set.
function dependencies(base: CloudState, op: CloudOperation) {
  const index = entityIndex(base.entities);
  const reads = new Set<string>(), writes = new Set<string>();
  const group = (...parts: (string | null)[]) => JSON.stringify(parts);
  for (const edit of op.edits) {
    const { kind, id } = edit;
    const key = targetKey(edit);
    writes.add(key);
    const old = index.get(key)?.value;
    if (kind === "pages") {
      const before = old as CloudContent["pages"][number] | undefined;
      const after = edit.value as CloudContent["pages"][number] | null;
      writes.add(group("record", id));
      if (before?.deletedAt !== after?.deletedAt || before?.parentId !== after?.parentId ||
          before?.position !== after?.position) {
        for (const row of [before, after]) {
          if (!row) continue;
          writes.add(group("siblings", row.parentId));
          if (row.parentId !== null) reads.add(group("pages", row.parentId));
        }
      }
      if ((before?.database || after?.database) && (before?.deletedAt !== after?.deletedAt ||
          canonicalOperation(before?.database) !== canonicalOperation(after?.database)))
        writes.add(group("schema", id));
    } else if (kind === "databases") {
      writes.add(group("schema", id));
    } else if (kind === "members") {
      const before = old as CloudContent["members"][number] | undefined;
      const after = edit.value as CloudContent["members"][number] | null;
      writes.add(group("record", id));
      for (const row of [before, after]) {
        if (!row) continue;
        reads.add(group("schema", row.databasePageId));
        if (before?.databasePageId !== after?.databasePageId ||
            before?.parentRecordId !== after?.parentRecordId || before?.position !== after?.position) {
          writes.add(group("subitems", row.databasePageId, row.parentRecordId));
          if (row.parentRecordId !== null) reads.add(group("record", row.parentRecordId));
        }
      }
    }
  }
  return { reads, writes };
}

type Dependencies = ReturnType<typeof dependencies>;
function overlaps(a: Dependencies, b: Dependencies) {
  for (const key of a.writes) if (b.writes.has(key) || b.reads.has(key)) return true;
  for (const key of a.reads) if (b.writes.has(key)) return true;
  return false;
}

/** One workspace epoch. No IO or awaits between receipt lookup and publication. */
export class MemoryCloudSync {
  private readonly initial: CloudState;
  private current: CloudState;
  private readonly log: { change: CloudChange; dependencies: Dependencies }[] = [];
  private readonly receipts = new Map<string, { request: string; result: CloudReceipt }>();

  constructor(scope: CloudScope, content: CloudContent) {
    this.initial = this.current = initialCloudState(scope, content);
  }

  snapshot() {
    return structuredClone(this.current);
  }

  changesAfter(head: number) {
    if (!Number.isSafeInteger(head) || head < 0 || head > this.current.head) throw new Error("Invalid cloud cursor");
    return structuredClone(this.log.slice(head).map(entry => entry.change));
  }

  private key({ workspaceId, epoch, deviceId, operationId }: OperationKey) {
    if (workspaceId !== this.current.workspaceId || epoch !== this.current.epoch)
      throw new Error("Wrong workspace or epoch");
    return canonical(operationKey.parse({ workspaceId, epoch, deviceId, operationId }));
  }

  receipt(identity: OperationKey) {
    return structuredClone(this.receipts.get(this.key(identity))?.result);
  }

  // Reconstruct a stale proposal's original context without storing a checkpoint per edit.
  private at(head: number): CloudState {
    if (head === this.current.head) return this.current;
    if (head > this.current.head) throw new Error("Invalid cloud cursor");
    const index = entityIndex(this.initial.entities);
    for (const { change } of this.log.slice(0, head)) {
      for (const edit of change.operation.edits) {
        const { kind, id, baseVersion, value } = edit;
        index.set(targetKey(edit), { kind, id, version: baseVersion + 1, value });
      }
    }
    return { ...this.initial, head, entities: [...index.values()] };
  }

  commit(input: CloudOperation): CloudReceipt {
    const op = operation.parse(input);
    const key = this.key(op);
    for (const edit of op.edits) {
      canonical(edit.id);
      canonical(edit.value, MAX_ENTITY_BYTES);
    }
    const request = canonicalOperation(op);
    const prior = this.receipts.get(key);
    if (prior) {
      if (prior.request !== request) throw new Error("Operation ID reused with different content");
      return structuredClone(prior.result);
    }

    const base = this.at(op.baseHead);
    const proposed = applyCloudChange(base, { sequence: base.head + 1, operation: op });
    const access = dependencies(base, op);
    const change = { sequence: this.current.head + 1, operation: structuredClone(op) };
    let candidate: CloudState | undefined;
    if (base === this.current) candidate = proposed;
    else if (!this.log.slice(base.head).some(entry => overlaps(access, entry.dependencies))) {
      // Two valid branches can still form a cycle or break a reference when combined.
      try {
        candidate = applyCloudChange(this.current, change);
      } catch {
        candidate = undefined;
      }
    }

    let result: CloudReceipt;
    if (candidate) {
      this.current = candidate;
      this.log.push({ change, dependencies: access });
      result = { status: "applied", sequence: change.sequence };
    } else {
      const concurrent = this.log.slice(base.head).map(entry => entry.change);
      result = { status: "conflict", proposal: change.operation, concurrent };
    }
    this.receipts.set(key, { request, result });
    return structuredClone(result);
  }
}
