import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryCloudAuth, type Device, type DeviceSession } from "../src/cloud-sync/auth/devices";
import { MacSessions } from "../src/cloud-sync/auth/mac";
import { MemorySupabaseAuth } from "../src/cloud-sync/auth/memory-supabase";
import { MemoryTokenStore } from "../src/cloud-sync/auth/ports";
import { GuardedSyncQueue } from "../src/cloud-sync/auth/queue";
import { WebSessions } from "../src/cloud-sync/auth/web";
import { cloudContent, diffCloudContent } from "../src/cloud-sync/diff";
import { MemoryCloudSync } from "../src/cloud-sync/memory";
import { MemorySyncProtocol } from "../src/cloud-sync/protocol/memory";
import type { SyncQueue } from "../src/cloud-sync/protocol/queue";
import { fixture } from "./fixtures/cloud-content";

const alice = { email: "alice@example.invalid", password: "test-a" };
const bob = { email: "bob@example.invalid", password: "test-b" };
const origin = "https://cloud.example.invalid";
const scope = { workspaceId: "personal", epoch: "first" };
const changes = { method: "GET", path: "/v2/workspaces/personal/changes?after=0", epoch: scope.epoch };
const snapshot = { ...changes, path: "/v2/workspaces/personal/snapshot" };

function setup() {
  const supabase = new MemorySupabaseAuth([{ ...alice, id: "A" }, { ...bob, id: "B" }]);
  const { content } = fixture();
  const engine = new MemoryCloudSync(scope, content);
  const other = new MemoryCloudSync({ ...scope, workspaceId: "other" }, content);
  const workspaces = [{ ownerId: "A", engine }, { ownerId: "B", engine: other }];
  const auth = MemoryCloudAuth.create({ enabled: true, supabase, workspaces })!;
  const store = new MemoryTokenStore();
  return { auth, supabase, engine, other, store, mac: new MacSessions(auth, store), web: new WebSessions(auth, origin) };
}

function headers({ setCookie, csrf }: { setCookie: string; csrf: string }) {
  return { origin, cookie: setCookie.split(";")[0], csrf };
}

async function login(web: WebSessions) {
  return headers(await web.signIn(headers(web.begin({ origin })), scope.workspaceId, alice));
}

function queue(device: Device, engine: MemoryCloudSync): SyncQueue {
  const base = engine.snapshot();
  const content = cloudContent(base);
  content.pages[0].title = "未送信";
  const op = diffCloudContent(base, content, { deviceId: device.deviceId, operationId: "edit" })!;
  return { ...device, pending: [op], receivedHead: 0, appliedHead: 0, unapplied: [] };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("opt-in device authority", () => {
  it("is off unless explicitly enabled, without even reading a workspace", () => {
    const { supabase, engine } = setup();
    const snapshot = vi.spyOn(engine, "snapshot");
    const options = { supabase, workspaces: [{ ownerId: "A", engine }] };
    expect(MemoryCloudAuth.create(options)).toBeNull();
    expect(MemoryCloudAuth.create({ ...options, enabled: false })).toBeNull();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("derives ownership from verified Auth identity, not the request or stored metadata", async () => {
    const { mac, store, auth, supabase } = setup();
    await expect(mac.signIn("personal", { ...alice, password: "wrong" })).rejects.toThrow("reauthenticate");
    await expect(mac.signIn("other", alice)).rejects.toThrow("forbidden");
    await expect(mac.signIn("missing", bob)).rejects.toThrow("forbidden");
    expect(await store.read()).toBeNull();
    const a = await mac.signIn("personal", alice);
    const b = await new MacSessions(auth, new MemoryTokenStore()).signIn("other", bob);
    const device = await a.identity();
    expect(device).toEqual({ ...scope, userId: "A", deviceId: expect.any(String) });
    expect(Object.isFrozen(device)).toBe(true);
    expect(await a.listDevices()).toEqual([device.deviceId]);
    await expect(b.revoke(device.deviceId)).rejects.toThrow("forbidden");
    expect(await b.sync(changes)).toMatchObject({ status: 403 });
    expect(await a.sync({ ...changes, epoch: "stale" })).toMatchObject({ body: { code: "epoch_mismatch" } });
    expect(await a.sync({ ...changes, userId: "B" })).toMatchObject({ status: 400 });
    vi.spyOn(supabase, "getUser").mockResolvedValueOnce({ id: "B" }).mockResolvedValueOnce(null);
    await expect(a.sync(changes)).rejects.toThrow("reauthenticate");
    await expect(a.listDevices()).rejects.toThrow("reauthenticate");
    expect(await a.sync(changes)).toMatchObject({ status: 200 });
  });

  it("stops all routes and cached handles immediately, even mid-verification", async () => {
    const { mac, web, supabase, engine } = setup();
    const a = await mac.signIn("personal", alice);
    const browser = web.session(await login(web));
    const device = await a.identity();
    const body = queue(device, engine).pending[0];
    const commit = { method: "POST", epoch: scope.epoch, path: "/v2/workspaces/personal/commits", body };
    expect(await browser.sync(commit)).toMatchObject({ status: 403 });
    expect(await a.sync(snapshot)).toMatchObject({ status: 200 });
    let resume!: (user: { id: string }) => void;
    const paused = new Promise<{ id: string }>(resolve => { resume = resolve; });
    vi.spyOn(supabase, "getUser").mockReturnValueOnce(paused);
    const inFlight = a.sync(commit);
    await browser.revoke(device.deviceId);
    resume({ id: "A" });
    await expect(inFlight).rejects.toThrow("device_revoked");
    for (const request of [commit, changes, snapshot, { ...snapshot, path: snapshot.path + "?head=0&part=0" },
      { ...changes, path: "/v2/workspaces/personal/receipts/edit" }]) {
      await expect(a.sync(request)).rejects.toThrow("device_revoked");
    }
    await expect(a.revoke((await browser.identity()).deviceId)).rejects.toThrow("device_revoked");
    await expect(mac.restore()).rejects.toThrow("device_revoked");
    expect(engine.snapshot().head).toBe(0);
    expect(await browser.listDevices()).toEqual([(await browser.identity()).deviceId]);
    const fresh = await mac.signIn("personal", alice);
    expect((await fresh.identity()).deviceId).not.toBe(device.deviceId);
    await expect(a.identity()).rejects.toThrow("device_revoked");
  });

  it("redacts provider failures and rejects expired credentials even on restart", async () => {
    vi.useFakeTimers();
    const { supabase, mac, web } = setup();
    vi.spyOn(supabase, "signInWithPassword").mockRejectedValueOnce(new Error("private provider diagnostic"));
    await expect(mac.signIn("personal", alice)).rejects.toMatchObject({ message: "reauthenticate" });
    const session = await mac.signIn("personal", alice);
    vi.advanceTimersByTime(3_600_000);
    await expect(session.sync(changes)).rejects.toThrow("reauthenticate");
    await expect(mac.restore()).rejects.toThrow("reauthenticate");
    const browser = web.session(await login(web));
    expect(await browser.listDevices()).toEqual([(await browser.identity()).deviceId]);
  });

  it("scopes snapshot pins to the registration, preserving other devices across retirement", async () => {
    const { mac, web } = setup();
    const handle = vi.spyOn(MemorySyncProtocol.prototype, "handle");
    const browser = web.session(await login(web));
    const previous = await mac.signIn("personal", alice);
    const part = { ...snapshot, path: snapshot.path + "?head=0&part=0" };
    expect(await previous.sync(snapshot)).toMatchObject({ status: 200 });
    expect(await browser.sync(snapshot)).toMatchObject({ status: 200 });
    await mac.signOut();
    const next = await mac.signIn("personal", alice);
    expect(await next.sync(part)).toMatchObject({ status: 410 });
    expect(await browser.sync(part)).toMatchObject({ status: 200 });
    const [retired, live, replacement, resumed] = handle.mock.contexts;
    expect(retired).not.toBe(live);
    expect(retired).not.toBe(replacement);
    expect(resumed).toBe(live);
  });
});

describe("web session", () => {
  it("keeps the original device and pending edits on a failed switch, but honors concurrent logout", async () => {
    const { web, engine, mac } = setup();
    const a = await login(web);
    const device = await web.session(a).identity();
    const local = new GuardedSyncQueue(queue(device, engine));
    await expect(web.signIn(a, "other", { ...bob, password: "wrong" })).rejects.toThrow("reauthenticate");
    expect(await web.session(a).identity()).toEqual(device);
    expect(await local.sendNext(web.session(a))).toMatchObject({ status: 200 });

    const other = await mac.signIn("other", bob);
    const switching = web.signIn(a, "other", bob);
    web.signOut(a);
    await expect(switching).rejects.toThrow("reauthenticate");
    expect(await other.listDevices()).toEqual([(await other.identity()).deviceId]);
    expect(() => web.session(a)).toThrow("forbidden");
  });

  it("uses a session cookie and separate synchronizer token, rotating both on login and switch", async () => {
    const { web, supabase } = setup();
    const signIn = vi.spyOn(supabase, "signInWithPassword");
    const initial = headers(web.begin({ origin }));
    expect(() => web.session(initial)).toThrow("reauthenticate");
    const result = await web.signIn(initial, "personal", alice);
    expect(result.setCookie).toMatch(/^__Host-folio-cloud=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
    const { accessToken, refreshToken } = await signIn.mock.results[0].value;
    for (const value of [accessToken, refreshToken, alice.password]) expect(JSON.stringify(result)).not.toContain(value);
    const a = headers(result);
    expect(a.csrf).not.toEqual(initial.csrf);
    expect(a.cookie).not.toEqual(initial.cookie);
    expect(a.cookie).not.toContain(a.csrf);
    await expect(web.signIn(initial, "personal", alice)).rejects.toThrow("forbidden");
    const old = web.session({ ...a, cookie: "other=x; " + a.cookie });
    expect(await old.sync(changes)).toMatchObject({ status: 200 });
    const b = headers(await web.signIn(a, "other", bob));
    expect(() => web.session(a)).toThrow("forbidden");
    await expect(old.identity()).rejects.toThrow("device_revoked");
    const next = web.session(b);
    expect(await next.identity()).toMatchObject({ userId: "B" });
    expect(web.signOut(b).setCookie).toContain("Max-Age=0");
    await expect(next.identity()).rejects.toThrow("device_revoked");
    expect(() => web.session(b)).toThrow("forbidden");
  });

  it("requires the exact configured HTTPS origin, one cookie and its CSRF token on all session actions", async () => {
    const { auth, web } = setup();
    for (const invalid of ["http://cloud.example.invalid", origin + "/", origin + "/path"])
      expect(() => new WebSessions(auth, invalid)).toThrow("invalid_request");
    const a = await login(web), b = await login(web);
    for (const bad of [{ origin: undefined }, { origin: "null" }, { origin: origin + ".invalid" },
      { origin: origin + ":8080" }, { cookie: "" }, { cookie: a.cookie + "; " + b.cookie },
      { cookie: b.cookie }, { csrf: b.csrf }, { csrf: undefined }]) {
      const request = { ...a, ...bad };
      expect(() => web.session(request)).toThrow("forbidden");
      expect(() => web.signOut(request)).toThrow("forbidden");
      await expect(web.signIn(request, "other", bob)).rejects.toThrow("forbidden");
    }
    expect(() => web.begin({})).toThrow("forbidden");
    expect(await web.session(a).identity()).toMatchObject({ userId: "A" });
  });

  it("expires login challenges and signed-in sessions; server restart does not accept stale cookies", async () => {
    vi.useFakeTimers();
    const { auth, web } = setup();
    const initial = headers(web.begin({ origin }));
    vi.advanceTimersByTime(300_000);
    await expect(web.signIn(initial, "personal", alice)).rejects.toThrow("reauthenticate");
    const a = await login(web);
    expect(() => new WebSessions(auth, origin).session(a)).toThrow("forbidden");
    vi.advanceTimersByTime(3_600_000);
    expect(() => web.session(a)).toThrow("reauthenticate");
  });
});

describe("Mac main session", () => {
  it("uses S256, exchanges once and rechecks protected storage on restart", async () => {
    const { mac, auth, store, supabase } = setup();
    const exchange = vi.spyOn(supabase, "exchangeCodeForSession");
    const start = await mac.beginPkce("personal");
    expect(start.codeChallengeMethod).toBe("S256");
    expect(start).not.toHaveProperty("verifier");
    const code = supabase.issueCode("A", start);
    const callback = start.redirectUri + "?code=" + code + "&state=" + start.state;
    const session = await mac.completePkce(callback);
    const params = exchange.mock.calls[0][0];
    expect(createHash("sha256").update(params.verifier).digest("base64url")).toBe(start.codeChallenge);
    expect(params.verifier).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify(session)).toBe("{}");
    expect(JSON.stringify(mac)).toBe("{}");
    await expect(mac.completePkce(callback)).rejects.toThrow("invalid_callback");
    await expect(supabase.exchangeCodeForSession(params)).rejects.toThrow("invalid_callback");
    const restarted = new MacSessions(auth, store);
    const restored = (await restarted.restore())!;
    expect(await restored.identity()).toEqual(await session.identity());
    await restarted.signOut();
    expect(await store.read()).toBeNull();
    expect(await restarted.restore()).toBeNull();
    await expect(restored.sync(changes)).rejects.toThrow("device_revoked");
  });

  it("rejects invalid callbacks before exchange, consumes state and expires pending requests", async () => {
    vi.useFakeTimers();
    const { mac, supabase, store } = setup();
    const exchange = vi.spyOn(supabase, "exchangeCodeForSession");
    for (const suffix of ["&code=extra", "&state=extra", "#fragment", "&error=access_denied", "&extra=1"]) {
      const { redirectUri, state } = await mac.beginPkce("personal");
      const url = redirectUri + "?code=x&state=" + state;
      await expect(mac.completePkce(url + suffix)).rejects.toThrow("invalid_callback");
      await expect(mac.completePkce(url)).rejects.toThrow("invalid_callback");
    }
    const url = async () => {
      const { redirectUri, state } = await mac.beginPkce("personal");
      return redirectUri + "?code=x&state=" + state;
    };
    await expect(mac.completePkce((await url()).replace("callback", "callback/"))).rejects.toThrow("invalid_callback");
    await expect(mac.completePkce((await url()) + "x")).rejects.toThrow("invalid_callback");
    const expired = await url();
    vi.advanceTimersByTime(300_000);
    await expect(mac.completePkce(expired)).rejects.toThrow("invalid_callback");
    expect(exchange).not.toHaveBeenCalled();
    expect(await store.read()).toBeNull();
  });

  it("binds the provider code to its verifier and rejects a cross-flow response", async () => {
    const { mac, supabase, store } = setup();
    const first = await mac.beginPkce("personal");
    const code = supabase.issueCode("A", first);
    const second = await mac.beginPkce("personal");
    expect(second.codeChallenge).not.toBe(first.codeChallenge);
    const callback = second.redirectUri + "?code=" + code + "&state=" + second.state;
    await expect(mac.completePkce(callback)).rejects.toThrow("reauthenticate");
    expect(await store.read()).toBeNull();
  });

  it("does not persist over a failed write, register an orphan or permit overlapping switches", async () => {
    const { mac, store } = setup();
    const first = mac.signIn("personal", alice);
    await expect(mac.signIn("other", bob)).rejects.toThrow("busy");
    const a = await first;
    const saved = (await store.read())!;
    saved.accessToken = "invalid";
    expect(await store.read()).not.toEqual(saved);
    vi.spyOn(store, "replace").mockRejectedValueOnce(new Error("private OS error"));
    await expect(mac.signIn("personal", alice)).rejects.toThrow("storage_unavailable");
    expect(await a.listDevices()).toEqual([saved.deviceId]);
    await store.replace(saved);
    await expect(mac.restore()).rejects.toThrow("reauthenticate");
    vi.spyOn(store, "read").mockRejectedValueOnce(new Error("private OS error"));
    await expect(mac.restore()).rejects.toThrow("storage_unavailable");
  });

  it("retires the live registration on sign-out even if the OS store cannot clear its copy", async () => {
    const { mac, store } = setup();
    const active = await mac.signIn("personal", alice);
    vi.spyOn(store, "replace").mockRejectedValueOnce(new Error("private OS error"));
    await expect(mac.signOut()).rejects.toThrow("storage_unavailable");
    await expect(active.identity()).rejects.toThrow("device_revoked");
    await expect(mac.restore()).rejects.toThrow("device_revoked");
  });
});

describe("queue binding", () => {
  it("commits once, retaining independent receive/apply positions and the original operation ID", async () => {
    const { mac, engine } = setup();
    const a = await mac.signIn("personal", alice);
    const original = queue(await a.identity(), engine);
    const local = new GuardedSyncQueue(original);
    original.pending[0].operationId = "mutated";
    const first = local.sendNext(a);
    await expect(local.sendNext(a)).rejects.toThrow("busy");
    expect(await first).toMatchObject({ status: 200, body: { sequence: 1 } });
    expect(await local.sendNext(a)).toBeNull();
    expect(await local.recover(a)).toMatchObject({ pending: [], appliedHead: 0, receivedHead: 0 });
    expect(await a.sync({ ...changes, path: "/v2/workspaces/personal/receipts/edit" })).toMatchObject({ status: 200 });
    expect(engine.snapshot().head).toBe(1);
  });

  it.each(["mac", "web"])("isolates old edits across %s account switch and explicit owner recovery", async host => {
    const { mac, web, engine, other } = setup();
    const initial = host === "web" ? await login(web) : null;
    const a = initial ? web.session(initial) : await mac.signIn("personal", alice);
    const original = queue(await a.identity(), engine);
    const local = new GuardedSyncQueue(original);
    const switched = initial ? headers(await web.signIn(initial, "other", bob)) : null;
    const b = switched ? web.session(switched) : await mac.signIn("other", bob);
    const dispatch = vi.spyOn(b, "sync");
    await expect(local.sendNext(b)).rejects.toThrow("queue_quarantined");
    expect(dispatch).not.toHaveBeenCalled();
    expect(local.quarantined).toBe(true);
    await expect(local.recover(b)).rejects.toThrow("forbidden");
    await expect(a.sync(changes)).rejects.toThrow("device_revoked");
    expect(JSON.stringify(local)).toBe("{}");
    const fresh = switched ? web.session(headers(await web.signIn(switched, "personal", alice)))
      : await mac.signIn("personal", alice);
    await expect(local.sendNext(fresh)).rejects.toThrow("queue_quarantined");
    const copy = await local.recover(fresh);
    expect(copy).toEqual(original);
    copy.pending.length = 0;
    expect(await local.recover(fresh)).toEqual(original);
    expect(engine.snapshot().head).toBe(0);
    expect(other.snapshot().head).toBe(0);
  });

  it("keeps the complete queue on revocation, including a lost ACK and unapplied changes", async () => {
    const { mac, web, engine } = setup();
    const a = await mac.signIn("personal", alice);
    const device = await a.identity();
    const browser = web.session(await login(web));
    const q = queue(device, engine);
    await a.sync({ ...changes, path: "/v2/workspaces/personal/commits", method: "POST", body: q.pending[0] });
    q.receivedHead = 1;
    q.unapplied = engine.changesAfter(0);
    const local = new GuardedSyncQueue(q);
    await browser.revoke(device.deviceId);
    await expect(local.sendNext(a)).rejects.toThrow("device_revoked");
    expect(local.quarantined).toBe(true);
    expect(await local.recover(browser)).toEqual(q);
    expect(engine.snapshot().head).toBe(1);
  });

  it("retains a conflicting proposal instead of consuming it as an ACK", async () => {
    const { mac, web, engine } = setup();
    const a = await mac.signIn("personal", alice);
    const browser = web.session(await login(web));
    const original = queue(await a.identity(), engine);
    const local = new GuardedSyncQueue(original);
    const remote = new GuardedSyncQueue(queue(await browser.identity(), engine));
    expect(await remote.sendNext(browser)).toMatchObject({ status: 200 });
    expect(await local.sendNext(a)).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect(await local.recover(a)).toEqual(original);
  });

  it("holds wrong owners, workspaces, generations, devices and mixed batches before any dispatch", async () => {
    const { mac, engine } = setup();
    const session = await mac.signIn("personal", alice);
    const q = queue(await session.identity(), engine);
    const dispatch = vi.spyOn(session, "sync");
    const reject = async (candidate: SyncQueue, device: DeviceSession) => {
      const local = new GuardedSyncQueue(candidate);
      await expect(local.sendNext(device)).rejects.toThrow("queue_quarantined");
      expect(local.quarantined).toBe(true);
    };
    await reject({ ...q, userId: "B" }, session);
    for (const patch of [{ workspaceId: "other" }, { epoch: "old" }, { deviceId: "replaced" }]) {
      const op = { ...q.pending[0], ...patch };
      await reject({ ...q, ...patch, pending: [op] }, session);
      await reject({ ...q, pending: [...q.pending, op] }, session);
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(engine.snapshot().head).toBe(0);
  });
});
