import { expect, it, vi } from "vitest";
import { MemoryTransferStore } from "../src/cloud-sync/transfers/memory-store";
import {
  downloadAttachment, uploadAttachment, type Attachment,
} from "../src/cloud-sync/transfers/transfer";
import { AssetInputError, sha256 } from "../src/platform/web/attachments";
import { ATTACHMENT_MAX_BYTES } from "../src/shared/assets";

const chunk = 6 * 1024 * 1024;
const day = 24 * 60 * 60 * 1000;

function setup(signatureLifetimeMs = 1000) {
  let now = 0;
  const refs = {
    current: new Set<string>(), history: new Set<string>(), conflicts: new Set<string>(),
    restorePoints: new Set<string>(), inFlight: new Set<string>(),
  };
  const store = new MemoryTransferStore({
    now: () => now, signatureLifetimeMs, graceMs: 100, references: () => refs,
  });
  return { store, refs, advance: (ms: number) => { now += ms; } };
}

async function attachment(blob = new Blob(["file"])) {
  const asset: Attachment = {
    id: crypto.randomUUID(), name: "添付", mime: "application/octet-stream",
    size: blob.size, sha256: await sha256(blob),
  };
  return { asset, blob };
}

it.each([
  [0, "single", [0]],
  [chunk - 1, "single", [chunk - 1]],
  [chunk, "single", [chunk]],
  [chunk + 1, "tus", [chunk, 1]],
  [20_000_000, "tus", [chunk, chunk, chunk, 20_000_000 - 3 * chunk]],
] as const)("transfers %i bytes via %s and rechecks the downloaded bytes", async (size, mode, sizes) => {
  const { store } = setup();
  const { asset, blob } = await attachment(new Blob([new Uint8Array(size)]));
  const append = vi.spyOn(store, "append");
  const transfer = await store.reserve(asset);
  expect(transfer).toMatchObject({ state: "reserved", offset: 0, mode });
  expect(await uploadAttachment(store, transfer.key, blob)).toEqual(asset);
  expect(append.mock.calls.map(([, , part]) => part.size)).toEqual(sizes);
  expect((await downloadAttachment(store, asset)).blob.size).toBe(size);
});

it("rejects oversized, malformed or unsafe metadata and oversized bodies", async () => {
  const { store } = setup();
  const { asset } = await attachment();
  expect(ATTACHMENT_MAX_BYTES).toBe(20_000_000);
  for (const invalid of [{ size: 20_000_001 }, { size: -1 }, { id: "x" }, { name: "../file" }, { sha256: "x" }]) {
    await expect(store.reserve({ ...asset, ...invalid })).rejects.toThrow();
  }
  const { key } = await store.reserve(asset);
  await expect(store.append(key, 0, new Blob(["files"]))).rejects.toThrow("size");
  await expect(uploadAttachment(store, key, new Blob(["files"]))).rejects.toThrow("size");
  expect(await store.resume(key)).toMatchObject({ state: "reserved", offset: 0 });
});

it("resumes from the store offset after losing an acknowledgement without overwriting bytes", async () => {
  const { store } = setup();
  const { asset, blob } = await attachment(new Blob([new Uint8Array(chunk), "tail"]));
  const { key } = await store.reserve(asset);
  const append = store.append.bind(store);
  const calls = vi.spyOn(store, "append").mockImplementationOnce(async (...args) => {
    await append(...args);
    throw new Error("disconnected");
  });
  await expect(uploadAttachment(store, key, blob)).rejects.toThrow("disconnected");
  expect(await store.resume(key)).toMatchObject({ state: "transferring", offset: chunk });
  await expect(store.reference(asset)).rejects.toThrow();
  await expect(store.verify(key)).rejects.toThrow();
  await expect(store.append(key, 0, blob.slice(0, chunk))).rejects.toThrow("offset");
  await expect(store.append(key, chunk + 1, blob.slice(chunk))).rejects.toThrow("offset");
  calls.mockClear();
  await uploadAttachment(store, key, blob);
  expect(calls.mock.calls.map(([, offset]) => offset)).toEqual([chunk]);
  expect(await (await store.reference(asset)).slice(chunk).text()).toBe("tail");
});

it("requires explicit upload, verification and commit even for an empty file", async () => {
  const { store, advance } = setup();
  const { asset, blob } = await attachment(new Blob());
  const { key, mode } = await store.reserve(asset, { unstable: true });
  expect(mode).toBe("tus");
  await expect(store.reference(asset)).rejects.toThrow();
  await expect(store.verify(key)).rejects.toThrow();
  expect((await store.append(key, 0, blob)).state).toBe("uploaded");
  await expect(store.append(key, 0, blob)).rejects.toThrow();
  await expect(store.reference(asset)).rejects.toThrow();
  await expect(store.commit(key)).rejects.toThrow();
  expect((await store.verify(key)).state).toBe("verified");
  await expect(store.reference(asset)).rejects.toThrow();
  const [first, second] = await Promise.all([store.commit(key), store.commit(key)]);
  expect(first.state).toBe("committed");
  expect(second).toEqual(first);
  advance(day);
  expect(await uploadAttachment(store, key, blob)).toEqual(asset);
  await expect(store.reference({ ...asset, sha256: "0".repeat(64) })).rejects.toThrow();
  expect((await store.reference(asset)).size).toBe(0);
});

it("does not replace a committed ID with a competing verified object or mutable metadata", async () => {
  const { store } = setup();
  const { asset, blob } = await attachment();
  const first = await store.reserve(asset);
  const other = await attachment(new Blob(["else"]));
  const competing = await store.reserve({ ...other.asset, id: asset.id });
  first.asset.name = "changed";
  await store.append(first.key, 0, blob);
  await store.append(competing.key, 0, other.blob);
  await Promise.all([store.verify(first.key), store.verify(first.key), store.verify(competing.key)]);
  await store.commit(first.key);
  await expect(store.commit(competing.key)).rejects.toThrow("already committed");
  await expect(store.reserve(asset)).rejects.toThrow("already committed");
  await expect(store.reference(first.asset)).rejects.toThrow();
  expect(await (await store.reference(asset)).text()).toBe("file");
});

it("quarantines same-size corruption and fake image headers, and detects download damage", async () => {
  const { store, advance } = setup();
  const { asset, blob } = await attachment();
  const bad = new Blob(["fake"], { type: asset.mime });
  const corrupt = await store.reserve(asset);
  const image = await store.reserve({ ...asset, mime: "image/png" });
  for (const { key, asset: expected } of [corrupt, image]) {
    await store.append(key, 0, key === corrupt.key ? bad : blob);
    await expect(store.verify(key)).rejects.toThrow(AssetInputError);
    expect((await store.resume(key)).state).toBe("corrupt");
    await expect(store.commit(key)).rejects.toThrow();
    await expect(store.reference(expected)).rejects.toThrow();
  }
  expect(await store.collect()).toEqual([]);
  advance(100);
  expect(await store.collect()).toEqual([corrupt.key, image.key]);
  const { key } = await store.reserve(asset);
  await uploadAttachment(store, key, blob);
  vi.spyOn(store, "reference").mockResolvedValueOnce(bad);
  await expect(downloadAttachment(store, asset)).rejects.toThrow(AssetInputError);
});

it.each([1000, day * 2])("expires at the earlier deadline (signature %i ms) and requires a fresh key", async ttl => {
  const { store, advance } = setup(ttl);
  const { asset, blob } = await attachment();
  const expired = await store.reserve(asset);
  expect(expired).toMatchObject({ signatureExpiresAt: ttl, uploadExpiresAt: day });
  await store.append(expired.key, 0, blob);
  await store.verify(expired.key);
  advance(Math.min(ttl, day));
  expect((await store.resume(expired.key)).state).toBe("expired");
  await expect(store.commit(expired.key)).rejects.toThrow();
  await expect(store.reference(asset)).rejects.toThrow();
  const fresh = await store.reserve(asset);
  expect(fresh.key).not.toBe(expired.key);
  expect(await store.collect()).toEqual([]);
  advance(100);
  expect(await store.collect()).toEqual([expired.key]);
  await expect(store.resume(expired.key)).rejects.toThrow("Unknown");
  expect(await uploadAttachment(store, fresh.key, blob)).toEqual(asset);
});

it("does not revive a key that expires during hashing", async () => {
  const { store, advance } = setup();
  const { asset, blob } = await attachment();
  const { key } = await store.reserve(asset);
  await store.append(key, 0, blob);
  const verification = store.verify(key);
  advance(1000);
  await expect(verification).rejects.toThrow("expired");
  await expect(store.commit(key)).rejects.toThrow();
  await expect(store.reference(asset)).rejects.toThrow();
});

it("rechecks live, historical, conflict, restore and in-flight references after a full grace period", async () => {
  const { store, refs, advance } = setup();
  const { asset, blob } = await attachment();
  const { key } = await store.reserve(asset);
  await uploadAttachment(store, key, blob);
  for (const pins of Object.values(refs)) {
    expect(await store.collect()).toEqual([]);
    advance(100);
    pins.add(asset.id);
    expect(await store.collect()).toEqual([]);
    pins.delete(asset.id);
  }
  expect(await store.collect()).toEqual([]);
  advance(99);
  expect(await store.collect()).toEqual([]);
  expect(await (await store.reference(asset)).text()).toBe("file");
  advance(1);
  expect(await store.collect()).toEqual([key]);
  await expect(store.reference(asset)).rejects.toThrow();
  expect(await store.collect()).toEqual([]);
});
