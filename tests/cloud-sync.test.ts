import { expect, it } from "vitest";
import { cloudManifest, type CloudContent } from "../src/cloud-sync/contract";
import { applyCloudChange, cloudContent, diffCloudContent, type CloudState } from "../src/cloud-sync/diff";
import { MemoryCloudSync } from "../src/cloud-sync/memory";
import { CLOUD_PART_BYTES, readCloudSnapshot, splitCloudSnapshot } from "../src/cloud-sync/snapshot";
import { fixture } from "./fixtures/cloud-content";

const scope = { workspaceId: "personal", epoch: "first" };

function workspace() {
  const { content } = fixture();
  for (const id of ["a", "b", "c"]) {
    content.pages.push({ ...content.pages[0], id, title: id, position: content.pages.length });
  }
  return new MemoryCloudSync(scope, content);
}

function page(content: CloudContent, id: string) {
  return content.pages.find(p => p.id === id)!;
}

function edit(base: CloudState, deviceId: string, update: (content: CloudContent) => void, operationId = "op") {
  const next = cloudContent(base);
  update(next);
  return diffCloudContent(base, next, { deviceId, operationId })!;
}

function rename(base: CloudState, device: string, id: string, title: string, operationId = "op") {
  return edit(base, device, content => { page(content, id).title = title; }, operationId);
}

function pull(server: MemoryCloudSync, base: CloudState) {
  return server.changesAfter(base.head).reduce(applyCloudChange, base);
}

it("converges three independent replicas without skipping earlier edits on a send ACK", async () => {
  const server = workspace();
  const mac = server.snapshot(), web = server.snapshot(), phone = server.snapshot();
  const a = rename(mac, "mac", "a", "Mac"), b = rename(web, "web", "b", "Web");
  expect(a.edits).toMatchObject([{ kind: "pages", id: "a", baseVersion: 1 }]);
  expect(server.commit(a)).toEqual({ status: "applied", sequence: 1 });
  const partial = pull(server, phone);
  expect(server.commit(b)).toEqual({ status: "applied", sequence: 2 });
  expect(server.commit(rename(partial, "phone", "c", "スマホ"))).toEqual({ status: "applied", sequence: 3 });
  const feed = server.changesAfter(0);
  expect(() => applyCloudChange(web, feed[1])).toThrow("cursor");
  expect(() => applyCloudChange(partial, feed[0])).toThrow("cursor");
  expect(() => server.changesAfter(4)).toThrow("cursor");
  const expected = cloudContent(mac);
  page(expected, "a").title = "Mac";
  page(expected, "b").title = "Web";
  page(expected, "c").title = "スマホ";
  const manifest = await cloudManifest(expected);
  for (const base of [mac, web, partial]) {
    const state = pull(server, base);
    expect(state).toEqual(server.snapshot());
    expect(await cloudManifest(cloudContent(state))).toEqual(manifest);
    expect(state.entities.filter(row => row.version === 2).map(row => row.id)).toEqual(["a", "b", "c"]);
    expect(diffCloudContent(state, expected, { deviceId: "other", operationId: "op" })).toBeNull();
  }
});

it("replays a lost ACK by the full tuple, rejects ID reuse and detaches callers from the log", () => {
  const server = workspace(), base = server.snapshot();
  const op = rename(base, "a:b", "a", "first", "c");
  expect(server.receipt(op)).toBeUndefined();
  const ack = server.commit(op);
  expect(server.commit(rename(base, "a", "b", "second", "b:c")).status).toBe("applied");
  expect(server.commit(JSON.parse(JSON.stringify(op)))).toEqual(ack);
  expect(server.receipt(op)).toEqual({ status: "applied", sequence: 1 });
  expect(() => server.commit({ ...op, operationId: "c", baseHead: 1 })).toThrow("reused");
  expect(() => server.commit({ ...op, epoch: "old" })).toThrow("epoch");
  expect(() => server.receipt({ ...op, workspaceId: "other" })).toThrow("workspace");
  op.edits[0].value = null;
  server.changesAfter(0)[0].operation.edits.length = 0;
  server.snapshot().entities.length = 0;
  expect(() => server.commit(op)).toThrow("reused");
  expect(server.changesAfter(0)).toHaveLength(2);
  expect(page(cloudContent(pull(server, base)), "a").title).toBe("first");
  expect(pull(server, base)).toEqual(server.snapshot());
});

it("keeps both branches of an atomic conflict even after a later resolution and a retry", () => {
  const server = workspace(), base = server.snapshot();
  const first = rename(base, "mac", "a", "first");
  const second = edit(base, "web", content => {
    page(content, "a").title = "second";
    page(content, "b").title = "do not partially apply";
  });
  server.commit(first);
  const conflict = server.commit(second);
  expect(conflict).toEqual({ status: "conflict", proposal: second, concurrent: [{ sequence: 1, operation: first }] });
  expect(page(cloudContent(server.snapshot()), "b").title).toBe("b");
  const resolution = rename(server.snapshot(), "web", "a", "merged", "resolution");
  expect(resolution.edits[0].baseVersion).toBe(2);
  expect(server.commit(resolution)).toEqual({ status: "applied", sequence: 2 });
  expect(server.commit(second)).toEqual(conflict);
  if (conflict.status === "conflict") conflict.proposal.edits.length = 0;
  expect(server.receipt(second)).toMatchObject({ proposal: second });
  expect(server.changesAfter(0)).toHaveLength(2);
});

it.each([true, false])("preserves an edit and permanent deletion in either order (delete first: %s)", deleteFirst => {
  const server = workspace(), base = server.snapshot();
  const deletion = edit(base, "mac", content => { content.pages = content.pages.filter(p => p.id !== "a"); });
  const update = rename(base, "web", "a", "offline");
  const [winner, loser] = deleteFirst ? [deletion, update] : [update, deletion];
  server.commit(winner);
  expect(server.commit(loser)).toMatchObject({ status: "conflict", proposal: loser, concurrent: [{ operation: winner }] });
  expect(server.snapshot().entities.find(row => row.id === "a")).toMatchObject({
    version: 2, value: deleteFirst ? null : { title: "offline" },
  });
  expect(pull(server, base)).toEqual(server.snapshot());
});

it("distinguishes trash, restore and tombstones, including a create/delete ABA", () => {
  const server = workspace(), base = server.snapshot();
  const trash = edit(base, "mac", content => { page(content, "a").deletedAt = 42; });
  server.commit(trash);
  expect(server.commit(rename(base, "web", "a", "stale")).status).toBe("conflict");
  const restore = edit(server.snapshot(), "mac", content => { page(content, "a").deletedAt = null; }, "restore");
  server.commit(restore);
  const beforeCreate = server.snapshot();
  const fresh = edit(beforeCreate, "phone", content => { content.pages.push({ ...page(content, "b"), id: "new" }); });
  expect(server.commit(fresh).status).toBe("applied");
  const remove = edit(server.snapshot(), "mac", content => {
    content.pages = content.pages.filter(p => p.id !== "new");
  }, "delete");
  server.commit(remove);
  expect(server.commit({ ...fresh, deviceId: "offline" }).status).toBe("conflict");
  expect(cloudContent(server.snapshot())).toEqual(cloudContent(base));
});

it.each([true, false])("checks DB definitions against record writes in either order (schema first: %s)", schemaFirst => {
  const server = workspace(), base = server.snapshot();
  const schema = edit(base, "mac", content => { content.databases[0].formulas[0].expression = "42"; });
  const values = edit(base, "web", content => { content.members[0].values.amount = 12; });
  const [winner, loser] = schemaFirst ? [schema, values] : [values, schema];
  server.commit(winner);
  expect(server.commit(loser).status).toBe("conflict");
  expect(server.snapshot().head).toBe(1);
});

it("checks sibling moves together but lets independent records change values", () => {
  const server = workspace(), base = server.snapshot();
  server.commit(edit(base, "mac", content => { page(content, "a").parentId = "root"; }));
  expect(server.commit(edit(base, "web", content => { page(content, "b").position = 11; })).status).toBe("conflict");
  for (const i of [0, 1]) {
    const update = edit(base, "writer" + i, content => { content.members[i].values.amount = 11; });
    expect(server.commit(update).status).toBe("applied");
  }
  expect(server.commit(rename(base, "phone", "child", "record")).status).toBe("conflict");
});

it("preserves both valid proposals when merging would introduce a dangling relation", () => {
  const server = workspace(), base = server.snapshot();
  const remove = edit(base, "mac", content => { content.pages = content.pages.filter(p => p.id !== "a"); });
  const link = edit(base, "web", content => { content.databases[0].relations.links.rel.parent.push("a"); });
  server.commit(remove);
  expect(server.commit(link)).toMatchObject({ status: "conflict", proposal: link, concurrent: [{ operation: remove }] });
  expect(server.snapshot().head).toBe(1);
});

it("rejects invalid or repeated targets and dangling references without consuming a sequence or receipt", () => {
  const server = workspace(), base = server.snapshot();
  const op = rename(base, "mac", "a", "first");
  const row = op.edits[0];
  for (const edits of [[row, row], [{ ...row, id: "b" }], [{ ...row, baseVersion: 0 }],
    [row, { ...row, id: "root", value: null }]]) {
    expect(() => server.commit({ ...op, edits })).toThrow();
    expect(server.snapshot()).toEqual(base);
    expect(server.receipt(op)).toBeUndefined();
  }
  expect(server.commit(op)).toEqual({ status: "applied", sequence: 1 });
});

it("pins a multi-part UTF-8 snapshot across writes and resumes at exactly its cursor", async () => {
  const server = workspace(), initial = server.snapshot();
  server.commit(edit(initial, "mac", content => {
    content.pages = content.pages.filter(p => p.id !== "b");
    page(content, "a").doc.content![0].content![0].text = "日本語".repeat(250_000);
  }));
  const pinned = server.snapshot();
  const transfer = splitCloudSnapshot(pinned);
  const later = rename(pinned, "web", "c", "after snapshot");
  pinned.entities.length = 0;
  server.commit(later);
  const { manifest, parts } = await transfer;
  expect(parts.length).toBeGreaterThan(2);
  expect(parts.every(part => part.size <= CLOUD_PART_BYTES)).toBe(true);
  const received = await readCloudSnapshot(scope, manifest, parts);
  expect(received).toEqual(applyCloudChange(initial, server.changesAfter(0)[0]));
  expect(received.entities.find(row => row.id === "b")).toMatchObject({ value: null, version: 2 });
  expect(pull(server, received)).toEqual(server.snapshot());
  await expect(readCloudSnapshot(scope, manifest, parts.slice(1))).rejects.toThrow("manifest");
  await expect(readCloudSnapshot(scope, manifest, [parts[1], parts[0], ...parts.slice(2)])).rejects.toThrow("hash");
  await expect(readCloudSnapshot(scope, { ...manifest, head: 2 }, parts)).rejects.toThrow("cursor");
  await expect(readCloudSnapshot({ ...scope, epoch: "other" }, manifest, parts)).rejects.toThrow("manifest");

});
