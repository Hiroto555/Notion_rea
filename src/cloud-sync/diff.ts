import { z } from "zod";
import { canonical } from "../collaboration/runtime/canonical";
import { CLOUD_FORMAT, cloudId, cloudKinds, MAX_ENTITY_BYTES, normalizeCloudContent, type CloudContent } from "./contract";

type Row = CloudContent[typeof cloudKinds[number]][number];
const id = z.string().min(1).max(500).refine(value => value !== "__proto__");
const scope = z.strictObject({ workspaceId: id, epoch: id });
export const operationKey = scope.extend({ deviceId: id, operationId: id });
const target = z.strictObject({ kind: z.enum(cloudKinds), id });
// Validate the row schema and cross-row references together, after staging all edits.
const value = z.custom<Row>(v => !!v && typeof v === "object" && !Array.isArray(v)).nullable();
const entity = target.extend({ version: z.int().positive(), value });
const edit = target.extend({ baseVersion: z.int().nonnegative(), value });
const state = scope.extend({
  format: z.literal(CLOUD_FORMAT), head: z.int().nonnegative(), entities: z.array(entity),
});
export const operation = operationKey.extend({
  baseHead: z.int().nonnegative(), edits: z.array(edit).min(1),
});
const change = z.strictObject({ sequence: z.int().positive(), operation });

export type CloudScope = z.infer<typeof scope>;
export type OperationKey = z.infer<typeof operationKey>;
export type CloudState = z.infer<typeof state>;
export type CloudOperation = z.infer<typeof operation>;
export type CloudChange = z.infer<typeof change>;
export type CloudEntity = z.infer<typeof entity>;

export function targetKey({ kind, id }: z.infer<typeof target>) {
  return JSON.stringify([kind, id]);
}

export function entityIndex(entities: CloudEntity[]) {
  return new Map(entities.map(row => [targetKey(row), row]));
}

function rows(input: CloudContent) {
  const content = normalizeCloudContent(input);
  return cloudKinds.flatMap(kind => content[kind].map(value => ({ kind, id: cloudId(value), value })));
}

export function initialCloudState(identity: CloudScope, input: CloudContent): CloudState {
  canonical(identity);
  return { ...scope.parse(identity), format: CLOUD_FORMAT, head: 0,
    entities: rows(input).map(row => ({ ...row, version: 1 })) };
}

/** A null value is a permanent deletion marker, not a never-seen ID (version zero). */
export function cloudContent(snapshot: CloudState): CloudContent {
  const data = Object.fromEntries(cloudKinds.map(kind => [kind, [] as Row[]]));
  const seen = new Set<string>();
  for (const row of snapshot.entities) {
    const key = targetKey(row);
    if (seen.has(key) || row.version > snapshot.head + 1) throw new Error("Invalid cloud version");
    seen.add(key);
    if (row.value === null) {
      if (row.version < 2) throw new Error("Invalid tombstone");
    } else {
      if (cloudId(row.value) !== row.id) throw new Error("Cloud target ID mismatch");
      data[row.kind].push(row.value);
    }
  }
  return normalizeCloudContent({ format: snapshot.format, ...data });
}

export function validateCloudState(input: unknown): CloudState {
  const snapshot = state.parse(input);
  canonical([snapshot.workspaceId, snapshot.epoch]);
  for (const row of snapshot.entities) canonical(row.id);
  assertNormalized(snapshot);
  return snapshot;
}

// The contract can normalize legacy DB shapes and fill defaults. Do not store a wire
// value that would turn into a new edit just by reading and diffing it again.
function assertNormalized(snapshot: CloudState) {
  const content = cloudContent(snapshot);
  const index = entityIndex(snapshot.entities);
  for (const kind of cloudKinds) {
    for (const row of content[kind]) {
      const original = index.get(targetKey({ kind, id: cloudId(row) }))!;
      if (canonical(original.value, MAX_ENTITY_BYTES) !== canonical(row, MAX_ENTITY_BYTES))
        throw new Error("Cloud row is not normalized");
    }
  }
}

export function diffCloudContent(base: CloudState, next: CloudContent,
  { deviceId, operationId }: Pick<OperationKey, "deviceId" | "operationId">): CloudOperation | null {
  const previous = entityIndex(base.entities);
  const edits: CloudOperation["edits"] = [];
  for (const row of rows(next)) {
    const key = targetKey(row);
    const old = previous.get(key);
    previous.delete(key);
    if (!old || canonical(old.value, MAX_ENTITY_BYTES) !== canonical(row.value, MAX_ENTITY_BYTES))
      edits.push({ ...row, baseVersion: old?.version ?? 0 });
  }
  for (const { kind, id, version, value } of previous.values()) {
    if (value !== null) edits.push({ kind, id, baseVersion: version, value: null });
  }
  if (!edits.length) return null;
  const { workspaceId, epoch, head: baseHead } = base;
  return operation.parse({ workspaceId, epoch, deviceId, operationId, baseHead, edits });
}

/** Only apply a contiguous feed. A successful send receipt is not a receive cursor. */
export function applyCloudChange(base: CloudState, input: CloudChange): CloudState {
  const { sequence, operation: op } = change.parse(input);
  if (op.workspaceId !== base.workspaceId || op.epoch !== base.epoch ||
      sequence !== base.head + 1 || op.baseHead > base.head) throw new Error("Invalid cloud cursor");
  const index = entityIndex(base.entities);
  const seen = new Set<string>();
  for (const { kind, id, baseVersion, value } of op.edits) {
    const key = targetKey({ kind, id });
    const old = index.get(key);
    if (seen.has(key) || (old?.version ?? 0) !== baseVersion) throw new Error("Invalid base version");
    if (canonical(old?.value ?? null, MAX_ENTITY_BYTES) === canonical(value, MAX_ENTITY_BYTES))
      throw new Error("Empty cloud edit");
    seen.add(key);
    index.set(key, { kind, id, version: baseVersion + 1, value });
  }
  const snapshot = { ...base, head: sequence, entities: [...index.values()] };
  assertNormalized(snapshot);
  return structuredClone(snapshot);
}
