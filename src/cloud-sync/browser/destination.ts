import { z } from "zod";
import { idbRequest, transact } from "../../platform/web/indexeddb";
import { canonicalOperation, operationFingerprint } from "../../shared/save-contract";
import { cloudManifest, workspaceIdSchema, type WorkspaceMetadata } from "../contract";
import { fromIndexedRows, toIndexedRows, type IndexedRows } from "../indexed-rows";
import { readRows, rowStores } from "./source";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identities = z.array(z.tuple([z.number().int().positive(), z.uuid()]));
const journal = z.strictObject({
  sourceName: workspaceIdSchema, workspaceId: workspaceIdSchema, migrationId: workspaceIdSchema,
  sourceGeneration: digest, sha256: digest, sourceHistory: identities,
  phase: z.enum(["reserved", "staged", "complete"]),
});
type Journal = z.infer<typeof journal>;
type Binding = Pick<Journal, "sourceName" | "workspaceId" | "migrationId">;

export async function openCloudDatabase(factory: IDBFactory, name: string) {
  const request = factory.open(name, 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore("meta");
    db.createObjectStore("pages", { keyPath: "id" });
    db.createObjectStore("databases", { keyPath: "pageId" });
    db.createObjectStore("members", { keyPath: "pageId" }).createIndex("databasePageId", "databasePageId");
    db.createObjectStore("versions", { keyPath: "id", autoIncrement: true }).createIndex("pageId", "pageId");
    db.createObjectStore("assets", { keyPath: "id" });
  };
  return idbRequest(request);
}

async function readJournal(tx: IDBTransaction) {
  const meta = tx.objectStore("meta");
  const raw = await idbRequest(meta.get("migration"));
  const state = raw === undefined ? undefined : journal.parse(raw);
  const expected = !state ? 0 : state.phase === "reserved" ? 1 : 3;
  if (await idbRequest(meta.count()) !== expected) throw new Error("Unexpected cloud metadata");
  return state;
}

function requireSame(actual: unknown, expected: unknown) {
  if (canonicalOperation(actual) !== canonicalOperation(expected)) throw new Error("Cloud migration mismatch");
}

export async function copyToCloud(
  db: IDBDatabase, source: IndexedRows, binding: Binding, check: () => void, signal: AbortSignal,
) {
  check();
  const prior = await transact(db, ["meta"], "readonly", readJournal);
  if (prior && (prior.migrationId !== binding.migrationId || prior.sourceName !== binding.sourceName ||
      prior.workspaceId !== binding.workspaceId)) throw new Error("Different migration or source");

  const sourceHistory = prior?.sourceHistory ?? source.versions.map<[number, string]>(row => [row.id, crypto.randomUUID()]);
  const sourceIds = new Map(sourceHistory);
  if (sourceIds.size !== source.versions.length || sourceIds.size !== sourceHistory.length)
    throw new Error("History inventory changed");
  const snapshot = await fromIndexedRows(source, sourceIds);
  const { sha256 } = await cloudManifest(snapshot.content);
  const sourceGeneration = await operationFingerprint({ sha256, sourceHistory });
  if (prior && (prior.sourceGeneration !== sourceGeneration || prior.sha256 !== sha256))
    throw new Error("Source generation changed");

  async function advance(previous: Journal | undefined, phase: Journal["phase"],
    copy?: Awaited<ReturnType<typeof toIndexedRows>>): Promise<Journal> {
    check();
    const next = { ...binding, sourceHistory, sourceGeneration, sha256, phase };
    await transact(db, [...rowStores, "meta"], "readwrite", async tx => {
      const abort = () => {
        try { tx.abort(); } catch { /* already committing */ }
      };
      signal.addEventListener("abort", abort);
      const cleanup = () => signal.removeEventListener("abort", abort);
      tx.addEventListener("abort", cleanup);
      tx.addEventListener("complete", cleanup);
      requireSame(await readJournal(tx), previous);
      if (phase !== "complete") {
        for (const name of rowStores) {
          const store = tx.objectStore(name);
          if (await idbRequest(store.count())) throw new Error("Cloud destination is not empty");
          if (copy) for (const row of copy.rows[name]) await idbRequest(store.add(row));
        }
      }
      const meta = tx.objectStore("meta");
      if (copy) {
        await idbRequest(meta.add(copy.rows.metadata, "workspaceMetadata"));
        await idbRequest(meta.add([...copy.historyIds], "historyIds"));
      }
      check();
      await idbRequest(meta.put(next, "migration"));
    });
    return next;
  }

  // Reserve before the large transaction so quota failures cannot remint IDs.
  let state = prior ?? await advance(undefined, "reserved");
  const copy = await toIndexedRows(snapshot, binding.workspaceId);
  if (state.phase === "reserved") state = await advance(state, "staged", copy);

  // Verify committed bytes, not the in-memory input. No hashing inside IDB transactions.
  const saved = await transact(db, [...rowStores, "meta"], "readonly", async tx => {
    requireSame(await readJournal(tx), state);
    const meta = tx.objectStore("meta");
    const metadata = await idbRequest<WorkspaceMetadata>(meta.get("workspaceMetadata"));
    const history = identities.parse(await idbRequest(meta.get("historyIds")));
    requireSame(history, [...copy.historyIds]);
    return { rows: { ...await readRows(tx), metadata, workspaceId: binding.workspaceId }, history };
  });
  const historyIds = new Map(saved.history);
  const verified = await fromIndexedRows(saved.rows, historyIds);
  if ((await cloudManifest(verified.content)).sha256 !== sha256) throw new Error("Cloud manifest mismatch");
  check();
  if (state.phase === "staged") await advance(state, "complete");
  return { databaseName: db.name, sourceGeneration, sha256, snapshot: verified, metadata: saved.rows.metadata, historyIds };
}
