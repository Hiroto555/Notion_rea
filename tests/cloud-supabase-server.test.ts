import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemorySupabaseAuth } from "../src/cloud-sync/auth/memory-supabase";
import { nonce } from "../src/cloud-sync/auth/ports";
import { CLOUD_FORMAT, cloudManifest } from "../src/cloud-sync/contract";
import { cloudContent, diffCloudContent, initialCloudState, type CloudOperation } from "../src/cloud-sync/diff";
import { MAX_COMMIT_BYTES } from "../src/cloud-sync/protocol/contract";
import { readCloudSnapshot } from "../src/cloud-sync/snapshot";
import { createSupabaseServer, type ServerOptions } from "../src/cloud-sync/supabase-server";
import type { Attachment } from "../src/cloud-sync/transfers/transfer";
import { canonical } from "../src/collaboration/runtime/canonical";
import { sha256 } from "../src/platform/web/attachments";
import { fixture } from "./fixtures/cloud-content";

const origin = "https://sync.example.invalid", provider = "https://storage.example.invalid";
const scope = { workspaceId: "pilot", epoch: "e1" };
const root = "/v2/workspaces/pilot/";
const owner = { email: "a@example.invalid", password: "test", id: crypto.randomUUID() };
const other = { email: "b@example.invalid", password: "test", id: crypto.randomUUID() };
const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

// Execute the adapter's scoped queries on disposable rows. Only emulate pg types, locks and the RPC.
function database() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(`attach ':memory:' as folio_private;
    create table folio_private.workspaces(workspace_id primary key, epoch, owner_id, head);
    create table folio_private.devices(workspace_id, epoch, owner_id, device_id, revoked_at);
    create table folio_private.entities(workspace_id, epoch, owner_id, kind, entity_id, version, value,
      primary key(workspace_id, epoch, kind, entity_id));
    create table folio_private.changes(workspace_id, epoch, owner_id, sequence, operation);
    create table folio_private.receipts(workspace_id, epoch, owner_id, device_id, operation_id, request_sha256,
      sequence, conflict, primary key(workspace_id, epoch, device_id, operation_id));
    create table folio_private.assets(workspace_id, epoch, owner_id, device_id, asset_id, size_bytes, sha256,
      verified_at, primary key(workspace_id, epoch, asset_id));`);
  for (const [workspace, user] of [["pilot", owner], ["other", other]] as const) {
    db.prepare("insert into workspaces values (?, 'e1', ?, 0)").run(workspace, user.id);
    for (const device of ["mac", "web"])
      db.prepare("insert into devices values (?, 'e1', ?, ?, null)").run(workspace, user.id, device);
  }
  db.function("clock_timestamp", () => Date.now() / 1000);
  db.function("to_timestamp", x => x);
  db.function("encode", (x, _format) => x);
  const store = vi.fn((user: string, head: number, raw: string, concurrent: string | null) => {
    const op: CloudOperation = JSON.parse(raw);
    const keys = [op.workspaceId, op.epoch, user];
    const row = db.prepare("select head from workspaces where workspace_id=? and epoch=? and owner_id=?").get(...keys);
    if (row?.head !== head) throw { code: "40001" };
    const digest = createHash("sha256").update(raw).digest("hex");
    const sequence = head + 1;
    const receipt = concurrent === null ? { status: "applied", sequence }
      : { status: "conflict", proposal: op, concurrent: JSON.parse(concurrent) };
    db.prepare("insert into receipts values (?,?,?,?,?,?,?,?)").run(...keys, op.deviceId, op.operationId, digest,
      concurrent === null ? sequence : null, concurrent === null ? null : JSON.stringify(receipt));
    if (concurrent === null) {
      db.prepare("update workspaces set head=? where workspace_id=?").run(sequence, op.workspaceId);
      db.prepare("insert into changes values (?,?,?,?,?)").run(...keys, sequence, raw);
      for (const edit of op.edits)
        db.prepare("insert or replace into entities values (?,?,?,?,?,?,?)").run(...keys, edit.kind, edit.id,
          edit.baseVersion + 1, JSON.stringify(edit.value));
    }
    return receipt;
  });
  const query: ServerOptions["query"] = async <Row>(sql: string, params: unknown[]) => {
    if (sql.includes("folio_private.store_operation(")) {
      const receipt = store(...params as Parameters<typeof store>);
      return { rows: [{ receipt } as Row] };
    }
    const statement = db.prepare(sql.replace("select from", "select 1 from").replace("for share", ""));
    const values = Object.fromEntries(params.map((p, i) => ["$" + (i + 1), p as number | string]));
    const rows = statement.all(values).map(row => {
      for (const k of ["conflict", "value", "operation"])
        if (typeof row[k] === "string") row[k] = JSON.parse(row[k]);
      return { ...row, verified: row.verified === 1 } as Row;
    });
    return { rows };
  };
  return { db, store, query, revoke: () => db.exec("update devices set revoked_at=1 where device_id='mac'") };
}

function storage() {
  const objects = new Map<string, Blob>();
  const prefix = provider + "/storage/v1/object/sign/pilot/";
  const upload = vi.fn(async (path: string, data: Blob, _options: { upsert: false }) => {
    if (objects.has(path)) return { error: { statusCode: 409 } };
    objects.set(path, data);
    return { error: null };
  });
  const createSignedUrl = vi.fn(async (path: string, _seconds: number) =>
    ({ data: { signedUrl: prefix + path + "?token=private" }, error: null }));
  const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], _init?: RequestInit) => {
    const data = objects.get(String(input).split("?")[0].slice(prefix.length));
    return data ? new Response(data) : new Response(null, { status: 404 });
  });
  return { objects, upload, createSignedUrl, fetch };
}

async function setup() {
  const sql = database(), bucket = storage();
  const auth = new MemorySupabaseAuth([owner, other]);
  const login = async (user: typeof owner, deviceId: string, workspaceId = "pilot") => ({
    ...await auth.signInWithPassword(user), ...scope, workspaceId, deviceId, userId: user.id,
  });
  const mac = await login(owner, "mac"), web = await login(owner, "web"), bob = await login(other, "mac", "other");
  const cookie = nonce(), csrf = nonce();
  const registrations = new Map<string, Awaited<ReturnType<ServerOptions["lookup"]>>>([
    [mac.accessToken, mac], [cookie, { ...web, csrf }], [bob.accessToken, bob],
  ]);
  const lookup = vi.fn(async (key: string) => registrations.get(key));
  const quotaExceeded = vi.fn(() => false);
  const options: ServerOptions = {
    enabled: true, origin, invitations: [
      { ...scope, ownerId: owner.id, newTestWorkspace: true },
      { ...scope, workspaceId: "other", ownerId: other.id, newTestWorkspace: true },
    ],
    auth, lookup, query: sql.query, quotaExceeded,
    storage: { origin: provider, bucketName: "pilot", bucket, fetch: bucket.fetch },
  };
  const server = createSupabaseServer(options)!;
  const headers = { origin, "x-folio-epoch": encodeURIComponent(scope.epoch) };
  const native = { ...headers, authorization: "Bearer " + mac.accessToken };
  const browser = { ...headers, cookie: "__Host-folio-cloud=" + cookie, "x-folio-csrf": csrf };
  const second = { ...headers, authorization: "Bearer " + bob.accessToken };
  const send = (path: string, init: RequestInit = {}) =>
    server(new Request(new URL(path, origin + root), { headers: native, ...init }));
  const post = (path: string, data: unknown, extra: Record<string, string> = native) =>
    send(path, { method: "POST", headers: { ...extra, "content-type": "application/json" }, body: JSON.stringify(data) });
  const grant = async (asset: Attachment, mode = "upload") => {
    const result = await post("assets/" + mode, asset);
    expect(result.status).toBe(200);
    return await result.json() as { url: string; expiresAt: number; method: string };
  };
  const put = (url: string, body: Blob, headers = native) => send(url, { method: "PUT", body, headers });
  return { ...sql, ...bucket, auth, registrations, lookup, quotaExceeded, options, server, mac, bob, native, browser,
    second, send, post, grant, put };
}

function change(deviceId = "mac", id = "one", content = "本文"): CloudOperation {
  return { ...scope, deviceId, operationId: id, baseHead: 0, edits: [
    { kind: "syncedBlocks", id: "block", baseVersion: 0, value: { id: "block", name: "共有", content, updatedAt: 1 } },
  ] };
}

async function attachment(size = 4) {
  const blob = new Blob([new Uint8Array(size)]);
  const asset: Attachment = { id: crypto.randomUUID(), size, sha256: await sha256(blob),
    mime: "application/octet-stream", name: "添付.bin" };
  return { blob, asset };
}

async function failed(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ code, retryable: code === "retryable" });
}

describe("invited personal pilot", () => {
  it("starts only by explicit opt-in and refuses shared or existing areas", async () => {
    const { options, lookup, server, native } = await setup();
    const [pilot] = options.invitations;
    for (const enabled of [false, undefined]) expect(createSupabaseServer({ ...options, enabled })).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect(() => createSupabaseServer({ ...options, origin: "http://sync.example.invalid" })).toThrow();
    expect(() => createSupabaseServer({ ...options, invitations: [pilot, { ...pilot, ownerId: other.id }] })).toThrow();
    expect(() => createSupabaseServer({ ...options,
      invitations: [{ ...pilot, newTestWorkspace: false as true }] })).toThrow();
    const request = new Request(origin + root + "snapshot", { headers: native });
    await failed(await createSupabaseServer({ ...options, invitations: [] })!(request), 403, "forbidden");
    expect((await server(request)).status).toBe(200);
  });

  it("requires exact HTTPS origin, epoch, unambiguous session and web CSRF", async () => {
    const { send, native, browser, lookup } = await setup();
    for (const path of ["http://sync.example.invalid" + root + "snapshot", "https://elsewhere.invalid" + root + "snapshot"])
      await failed(await send(path), 403, "forbidden");
    for (const headers of [{ ...native, origin: "null" }, { ...native, origin: origin + ".evil" },
      { ...native, "sec-fetch-site": "same-site" }, { authorization: native.authorization }])
      await failed(await send("snapshot", { headers }), 403, "forbidden");
    expect(lookup).not.toHaveBeenCalled();
    await failed(await send("snapshot", { headers: { origin } }), 401, "reauthenticate");
    await failed(await send("snapshot", { headers: { ...browser, "x-folio-csrf": "" } }), 403, "forbidden");
    await failed(await send("snapshot", { headers: { ...browser, cookie: browser.cookie + "; " + browser.cookie } }),
      401, "reauthenticate");
    await failed(await send("snapshot", { headers: { ...browser, ...native } }), 401, "reauthenticate");
    const get = new Headers(browser);
    get.delete("origin");
    get.set("sec-fetch-site", "same-origin");
    expect((await send("snapshot", { headers: get })).status).toBe(200);
    await failed(await send("commits", { method: "POST", headers: get }), 403, "forbidden");
    await failed(await send("snapshot", { headers: { ...native, "x-folio-epoch": "stale" } }), 409, "epoch_mismatch");
  });

  it.each(["世代1", " e1 ", "%20"])("preserves the exact epoch %j through Fetch headers", async epoch => {
    const { db, mac, native, options } = await setup();
    mac.epoch = epoch;
    db.prepare("update workspaces set epoch=? where workspace_id='pilot'").run(epoch);
    db.prepare("update devices set epoch=? where workspace_id='pilot'").run(epoch);
    const handler = createSupabaseServer({ ...options, invitations: [{ ...options.invitations[0], epoch }] })!;
    const read = (value: string) => handler(new Request(origin + root + "snapshot",
      { headers: { ...native, "x-folio-epoch": value } }));
    const encoded = encodeURIComponent(epoch);
    expect(await (await read(encoded)).json()).toMatchObject({ epoch });
    await failed(await read(encodeURIComponent(encoded)), 409, "epoch_mismatch");
    await failed(await read("e1"), 409, "epoch_mismatch");
  });

  it("does not accept client identity, cross-account paths, or a swapped provider identity", async () => {
    const { post, send, auth, second, native, db, store } = await setup();
    await failed(await post("commits", { ...change(), userId: owner.id }), 400, "invalid_request");
    await failed(await post("commits", change("web"), { ...native, "x-folio-device": "web" }), 403, "forbidden");
    await failed(await send("snapshot", { headers: second }), 403, "forbidden");
    await failed(await send("../other/changes?after=0"), 403, "forbidden");
    vi.spyOn(auth, "getUser").mockResolvedValueOnce({ id: other.id });
    await failed(await post("commits", change()), 401, "reauthenticate");
    db.prepare("update workspaces set owner_id=? where workspace_id='pilot'").run(other.id);
    await failed(await post("commits", change()), 403, "forbidden");
    expect(store).not.toHaveBeenCalled();
  });

  it("blocks disabled devices on all routes, including an already authorized read", async () => {
    const { send, post, revoke, auth, store } = await setup();
    expect((await send("snapshot")).status).toBe(200);
    const getUser = auth.getUser.bind(auth);
    vi.spyOn(auth, "getUser").mockImplementationOnce(getUser).mockImplementationOnce(async token => {
      revoke();
      return getUser(token);
    });
    await failed(await send("snapshot?head=0&part=0"), 403, "device_revoked");
    for (const path of ["snapshot", "snapshot?head=0&part=0", "receipts/one", "changes?after=0"])
      await failed(await send(path), 403, "device_revoked");
    await failed(await post("commits", change()), 403, "device_revoked");
    await failed(await post("assets/upload", (await attachment()).asset), 403, "device_revoked");
    expect(store).not.toHaveBeenCalled();
  });

  it("rechecks both epoch and token lifetime, including during a commit", async () => {
    const { send, post, auth, mac, store, db } = await setup();
    db.exec("update workspaces set epoch='new'");
    await failed(await send("snapshot"), 409, "epoch_mismatch");
    db.exec("update workspaces set epoch='e1'");
    const getUser = auth.getUser.bind(auth);
    vi.spyOn(auth, "getUser").mockImplementationOnce(getUser).mockImplementationOnce(async token => {
      const user = await getUser(token);
      vi.spyOn(Date, "now").mockReturnValue(mac.expiresAtMs);
      return user;
    });
    await failed(await post("commits", change()), 401, "reauthenticate");
    await failed(await send("snapshot"), 401, "reauthenticate");
    expect(store).not.toHaveBeenCalled();
  });

  it("stops a signed-out session even while Supabase still accepts the token", async () => {
    const { registrations, auth, mac, send } = await setup();
    const getUser = auth.getUser.bind(auth);
    vi.spyOn(auth, "getUser").mockImplementationOnce(async token => {
      registrations.delete(token);
      return getUser(token);
    });
    await failed(await send("changes?after=0"), 401, "reauthenticate");
    expect(await getUser(mac.accessToken)).toEqual({ id: owner.id });
  });
});

describe("private /v2 protocol over Fetch", () => {
  it("replays a lost ACK from canonical bytes, even at quota, without advancing twice", async () => {
    const { send, post, store, quotaExceeded, browser } = await setup();
    const op = change();
    const applied = { status: "applied", sequence: 1 };
    expect(await (await post("commits", op)).json()).toEqual(applied);
    expect(store).toHaveBeenCalledWith(owner.id, 0, canonical(op), null);
    quotaExceeded.mockReturnValue(true);
    expect(await (await post("commits", Object.fromEntries(Object.entries(op).reverse()))).json()).toEqual(applied);
    expect(await (await send("receipts/one")).json()).toEqual(applied);
    await failed(await send("receipts/one", { headers: browser }), 404, "receipt_not_found");
    await failed(await post("commits", change("mac", "one", "different")), 409, "operation_id_reused");
    await failed(await post("commits", change("mac", "two")), 507, "quota_exceeded");
    expect(store).toHaveBeenCalledTimes(1);
    expect(await (await send("changes?after=0")).json()).toEqual({
      ...scope, after: 0, head: 1, changes: [{ sequence: 1, operation: op }],
    });
  });

  it("recomputes a stale decision at the new head and freezes the conflict receipt", async () => {
    const { send, post, browser, store } = await setup();
    const winner = change("web", "win"), proposal = change();
    const save = store.getMockImplementation()!;
    store.mockImplementationOnce(() => {
      save(owner.id, 0, canonical(winner), null);
      throw { code: "40001" };
    });
    const result = await post("commits", proposal);
    expect(result.status).toBe(409);
    const conflict = { code: "conflict", retryable: false, proposal, concurrent: { after: 0, through: 1 } };
    expect(await result.json()).toEqual(conflict);
    expect(store).toHaveBeenLastCalledWith(owner.id, 1, canonical(proposal), expect.any(String));
    expect(JSON.parse(store.mock.calls.at(-1)![3]!)).toEqual([{ sequence: 1, operation: winner }]);
    const disjoint = change("web", "second");
    disjoint.edits[0].id = "new";
    Object.assign(disjoint.edits[0].value!, { id: "new" });
    expect(await (await post("commits", disjoint, browser)).json()).toEqual({ status: "applied", sequence: 2 });
    expect(await (await send("receipts/one")).json()).toEqual(conflict);
    expect(await (await post("commits", proposal)).json()).toEqual(conflict);
  });

  it("does not publish invalid, non-normalized, oversized or out-of-scope operations", async () => {
    const { send, post, native, store } = await setup();
    const op = change();
    for (const bad of [{ ...op, epoch: "stale" }, { ...op, workspaceId: "other" }, { ...op, baseHead: 9 },
      { ...op, edits: [...op.edits, ...op.edits] }, { ...op, edits: [{ ...op.edits[0], baseVersion: 1 }] },
      { ...op, edits: [{ ...op.edits[0], value: { id: "block" } }] }])
      await failed(await post("commits", bad), 400, "invalid_request");
    for (const path of ["changes?after=1", "changes?after=00", "snapshot?part=0", "receipts/a%2Fb"])
      await failed(await send(path), 400, "invalid_request");
    await failed(await send("commits", { method: "POST", body: "{}" }), 400, "invalid_request");
    const headers = { ...native, "content-type": "application/json" };
    await failed(await send("commits", { method: "POST", headers, body: "{" }), 400, "invalid_request");
    await failed(await send("commits", { method: "POST", headers, body: new Uint8Array(MAX_COMMIT_BYTES + 1) }),
      413, "payload_too_large");
    expect(store).not.toHaveBeenCalled();
  });

  it("bounds retries on a moving head and honors revocation in the SQL write itself", async () => {
    const { post, store } = await setup();
    store.mockImplementation(() => { throw { code: "40001" }; });
    await failed(await post("commits", change()), 503, "retryable");
    expect(store).toHaveBeenCalledTimes(3);
    store.mockImplementationOnce(() => { throw { code: "42501" }; });
    await failed(await post("commits", change()), 403, "device_revoked");
  });

  it("pins snapshots by device and checks all seven collections and bytes on the other device", async () => {
    const { post, send, put, grant, browser, second } = await setup();
    const { content, blobs } = fixture();
    content.pageMetadata = [{ pageId: "root", tags: ["同期"] }];
    content.syncedBlocks = [{ id: "shared", name: "共有", content: "テスト", updatedAt: 1 }];
    const asset = content.assets[0];
    const blank = initialCloudState(scope, { format: CLOUD_FORMAT, pages: [], databases: [], members: [],
      versions: [], assets: [], pageMetadata: [], syncedBlocks: [] });
    const op = diffCloudContent(blank, content, { deviceId: "mac", operationId: "first" })!;
    expect((await send("snapshot", { headers: browser })).status).toBe(200);
    await failed(await post("commits", op), 400, "invalid_request");
    await failed(await post("assets/download", asset), 400, "invalid_request");
    expect((await put((await grant(asset)).url, blobs.get(asset.id)!)).status).toBe(200);
    expect((await post("commits", op)).status).toBe(200);
    const part = (head: number) => "snapshot?head=" + head + "&part=0";
    await failed(await send(part(0)), 410, "snapshot_expired");
    expect((await send(part(0), { headers: browser })).status).toBe(200);
    const manifest = await (await send("snapshot", { headers: browser })).json();
    await failed(await send(part(0), { headers: browser }), 410, "snapshot_expired");
    const bytes = await send(part(1), { headers: browser });
    const state = await readCloudSnapshot(scope, manifest, [await bytes.blob()]);
    expect(await cloudManifest(cloudContent(state))).toEqual(await cloudManifest(content));
    const download = await (await post("assets/download", asset, browser)).json();
    expect(await sha256(await (await send(download.url, { headers: browser })).blob())).toBe(asset.sha256);
    await failed(await post("../other/assets/download", asset, second), 400, "invalid_request");
    expect(await (await send("../other/changes?after=0", { headers: second })).json()).toMatchObject({ head: 0 });
  });
});

describe("private Storage grants", () => {
  it.each([0, 20_000_000])("verifies and publishes %i bytes once, then revalidates downloads", async size => {
    const { send, put, grant, upload, createSignedUrl, fetch, objects } = await setup();
    const { asset, blob } = await attachment(size);
    const grantTime = Date.now();
    const ticket = await grant(asset);
    expect(ticket.url).toMatch(/^https:\/\/sync.example.invalid\/v2\/workspaces\/pilot\/assets\//);
    expect(ticket.url).not.toContain("private");
    expect(ticket.method).toBe("PUT");
    expect(ticket.expiresAt - grantTime).toBeGreaterThanOrEqual(60_000);
    expect(ticket.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(await (await put(ticket.url, blob)).json()).toEqual({
      id: asset.id, state: "committed", size, sha256: asset.sha256,
    });
    expect((await put(ticket.url, blob)).status).toBe(200);
    expect(upload).toHaveBeenCalledTimes(1);
    const [path] = objects.keys();
    expect(upload).toHaveBeenCalledWith(path, expect.any(Blob), { upsert: false, contentType: "application/octet-stream" });
    expect(createSignedUrl).toHaveBeenCalledWith(path, 60);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), { redirect: "error", credentials: "omit", cache: "no-store" });
    const response = await send((await grant(asset, "download")).url);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(await sha256(await response.blob())).toBe(asset.sha256);
  });

  it("enforces the decimal cap on metadata and streamed bodies, plus size, SHA-256 and image claims", async () => {
    const { post, put, grant, upload } = await setup();
    const { asset, blob } = await attachment();
    await failed(await post("assets/upload", { ...asset, size: 20_000_001 }), 413, "payload_too_large");
    for (const invalid of [{ size: -1 }, { size: 0.5 }, { id: "../x" }, { sha256: "bad" }, { name: "a/b" }])
      await failed(await post("assets/upload", { ...asset, ...invalid }), 400, "invalid_request");
    const { url } = await grant(asset);
    await failed(await put(url, new Blob(["short"])), 413, "payload_too_large");
    await failed(await put(url, new Blob(["abc"])), 400, "invalid_request");
    await failed(await put(url, new Blob(["abcd"])), 400, "invalid_request");
    await failed(await put((await grant({ ...asset, mime: "image/png" })).url, blob), 400, "invalid_request");
    const max = await grant({ ...asset, size: 20_000_000 });
    await failed(await put(max.url, new Blob([new Uint8Array(20_000_001)])), 413, "payload_too_large");
    expect(upload).not.toHaveBeenCalled();
  });

  it("binds signatures to the exact method, device, account, epoch and deadline", async () => {
    const { grant, put, send, native, browser, second, upload, db } = await setup();
    const { asset, blob } = await attachment();
    const { url, expiresAt } = await grant(asset);
    await failed(await send(url), 403, "forbidden");
    await failed(await put(url.slice(0, -1) + (url.endsWith("a") ? "b" : "a"), blob), 403, "forbidden");
    await failed(await send(url, { method: "PUT", headers: browser, body: blob }), 403, "forbidden");
    await failed(await put(url.replace("/pilot/", "/other/"), blob, second), 403, "forbidden");
    await failed(await put(url, blob, { ...native, "x-folio-epoch": "new" }), 409, "epoch_mismatch");
    vi.spyOn(Date, "now").mockReturnValue(expiresAt);
    await failed(await put(url, blob), 403, "forbidden");
    db.exec("update devices set revoked_at=1");
    await failed(await put(url, blob), 403, "device_revoked");
    expect(upload).not.toHaveBeenCalled();
  });

  it("does not publish corrupt, truncated or oversized readbacks and resumes a lost upload response", async () => {
    const { grant, put, post, fetch, upload, objects, send } = await setup();
    const { asset, blob } = await attachment();
    const { url } = await grant(asset);
    for (const [text, status] of [["abcd", 400], ["ab", 400], ["abcde", 413]] as const) {
      fetch.mockResolvedValueOnce(new Response(text));
      await failed(await put(url, blob), status, status === 400 ? "invalid_request" : "payload_too_large");
      await failed(await post("assets/download", asset), 400, "invalid_request");
    }
    expect((await put(url, blob)).status).toBe(200);
    expect(upload).toHaveBeenCalledTimes(4);
    expect(objects.size).toBe(1);
    await failed(await post("assets/upload", { ...asset, sha256: "1".repeat(64) }), 400, "invalid_request");
    const read = await grant(asset, "download");
    fetch.mockResolvedValueOnce(new Response("abcd"));
    await failed(await send(read.url), 400, "invalid_request");
    vi.spyOn(Date, "now").mockReturnValue(read.expiresAt);
    await failed(await send(read.url), 403, "forbidden");
  });

  it("revokes a previously issued download immediately without disabling the other device", async () => {
    const { send, post, put, grant, browser, revoke, fetch } = await setup();
    const { asset, blob } = await attachment();
    expect((await put((await grant(asset)).url, blob)).status).toBe(200);
    const read = await grant(asset, "download");
    revoke();
    fetch.mockClear();
    await failed(await send(read.url), 403, "device_revoked");
    expect(fetch).not.toHaveBeenCalled();
    const next = await (await post("assets/download", asset, browser)).json();
    expect((await send(next.url, { headers: browser })).status).toBe(200);
  });

  it("caps grants at token expiry and refuses expiry during the last authorization check", async () => {
    const { auth, grant, send, mac, put } = await setup();
    const { asset, blob } = await attachment();
    mac.expiresAtMs = Date.now() + 30_000;
    const upload = await grant(asset);
    expect(upload.expiresAt).toBe(mac.expiresAtMs);
    expect((await put(upload.url, blob)).status).toBe(200);
    mac.expiresAtMs += 120_000;
    const read = await grant(asset, "download");
    const getUser = auth.getUser.bind(auth);
    vi.spyOn(auth, "getUser").mockImplementationOnce(getUser).mockImplementationOnce(async token => {
      vi.spyOn(Date, "now").mockReturnValue(read.expiresAt);
      return getUser(token);
    });
    await failed(await send(read.url), 403, "forbidden");
  });

  it("verifies an existing reservation only after readback, and will not relabel arbitrary bytes as an image", async () => {
    const { post, db, grant, put } = await setup();
    const { asset, blob } = await attachment();
    db.prepare("insert into assets values ('pilot','e1',?,'mac',?,?,?,null)")
      .run(owner.id, asset.id, asset.size, asset.sha256);
    await failed(await post("assets/download", asset), 400, "invalid_request");
    expect((await put((await grant(asset)).url, blob)).status).toBe(200);
    expect(db.prepare("select verified_at from assets").get()?.verified_at).toBeTypeOf("number");
    const op = change();
    op.edits = [{ kind: "assets", id: asset.id, baseVersion: 0, value: { ...asset, mime: "image/png" } }];
    await failed(await post("commits", op), 400, "invalid_request");
  });

  it.each(["expiry", "revocation", "quota"])("does not confirm after mid-flight %s", async event => {
    const { fetch, post, grant, put, revoke, quotaExceeded, db } = await setup();
    const { asset, blob } = await attachment();
    const { url, expiresAt } = await grant(asset);
    fetch.mockImplementationOnce(async () => {
      if (event === "expiry") vi.spyOn(Date, "now").mockReturnValue(expiresAt);
      if (event === "revocation") revoke();
      if (event === "quota") quotaExceeded.mockReturnValue(true);
      return new Response(blob);
    });
    const status = event === "quota" ? 507 : 403;
    await failed(await put(url, blob), status,
      event === "quota" ? "quota_exceeded" : event === "revocation" ? "device_revoked" : "forbidden");
    expect(db.prepare("select * from assets").all()).toEqual([]);
    if (event === "quota") await failed(await post("assets/upload", asset), 507, "quota_exceeded");
  });

  it("never follows provider redirects or leaks signed URLs, query failures or tokens", async () => {
    const { grant, put, createSignedUrl, fetch, auth, send, mac } = await setup();
    const { asset, blob } = await attachment();
    const { url } = await grant(asset);
    createSignedUrl.mockResolvedValueOnce({ data: { signedUrl: "https://elsewhere.invalid/?token=private" }, error: null });
    await failed(await put(url, blob), 503, "retryable");
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRejectedValueOnce(new Error(provider + "?token=private"));
    await failed(await put(url, blob), 503, "retryable");
    vi.spyOn(auth, "getUser").mockRejectedValueOnce(new Error(mac.accessToken));
    await failed(await send("snapshot"), 503, "retryable");
  });
});
