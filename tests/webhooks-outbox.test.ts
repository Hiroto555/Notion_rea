import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWebhookOutbox, verifyWebhook, type WebhookCommit, type WebhookHost } from "../src/webhooks";

const { request, lookup } = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn() }));
vi.mock("node:https", () => ({ request }));
vi.mock("node:dns/promises", () => ({ lookup }));

const keys = { current: randomBytes(32) };
const route = {
  workspaceId: "workspace", epoch: "generation1", subscriptionId: "billing",
  endpoint: "https://hooks.example/events?token=private",
};
const metadata = { eventId: "evt1", type: "page.updated", targetId: "page1", version: 3 } as const;
const commit: WebhookCommit = {
  workspaceId: route.workspaceId, epoch: route.epoch, status: "SERVER_ACCEPTED", ...metadata,
};
const authorize = vi.fn<WebhookHost["authorize"]>();
const host: WebhookHost = { ...route, enabled: true, now: () => now, authorize };
const receiver = vi.fn<(body: string, headers: Record<string, string>) => number>();
let now: number;
let db: DatabaseSync;

beforeEach(() => {
  vi.resetAllMocks();
  db = new DatabaseSync(":memory:");
  now = 1_800_000_000_000;
  authorize.mockResolvedValue(keys);
  lookup.mockResolvedValue([{ address: "1.1.1.1" }]);
  receiver.mockReturnValue(204);
  request.mockImplementation((_url, options, reply) => {
    let fail: (error: unknown) => void;
    return {
      on: (_name: string, callback: typeof fail) => { fail = callback; },
      end(body: string) {
        try {
          reply({ statusCode: receiver(body, options.headers), destroy: vi.fn() });
        } catch (error) {
          fail(error);
        }
      },
    };
  });
});
afterEach(() => db.close());

type Queue = NonNullable<ReturnType<typeof createWebhookOutbox>>;
function publish(queue: Queue, event = commit) {
  db.exec("BEGIN");
  try {
    const id = queue.enqueue(event);
    db.exec("COMMIT");
    return id;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

it("defaults off without schema or network activity and rejects unsafe subscriptions", () => {
  expect(createWebhookOutbox(db)).toBeNull();
  expect(() => createWebhookOutbox(db, { ...host, endpoint: "http://hooks.example" })).toThrow();
  expect(db.prepare("SELECT * FROM sqlite_schema").all()).toEqual([]);
  expect(lookup).not.toHaveBeenCalled();
});

it("participates in the authority transaction, never dispatching rolled back or unaccepted events", async () => {
  const queue = createWebhookOutbox(db, host)!;
  expect(() => queue.enqueue(commit)).toThrow(/transaction/);
  db.exec("CREATE TABLE changes (id INTEGER); BEGIN; INSERT INTO changes VALUES (1)");
  queue.enqueue(commit);
  await expect(queue.dispatchNext()).rejects.toThrow(/transaction/);
  db.exec("ROLLBACK");
  expect(db.prepare("SELECT * FROM changes").all()).toEqual([]);
  for (const patch of [
    { status: "REJECTED" }, { status: "INVALIDATED" }, { status: "draft" }, { type: "yjs.update" },
    { workspaceId: "other" }, { epoch: "other" }, { targetId: { text: "body" } }, { version: -1 },
  ]) expect(() => publish(queue, { ...commit, ...patch } as WebhookCommit)).toThrow();
  expect(await queue.dispatchNext()).toBe("idle");
  expect(request).not.toHaveBeenCalled();
});

it("projects just four fields, remains idempotent across acknowledgements and rejects conflicting IDs", async () => {
  const queue = createWebhookOutbox(db, host)!;
  const edit = { ...commit, body: "private", title: "private", command: { text: "private" } };
  const id = publish(queue, edit);
  expect(publish(queue)).toBe(id);
  expect(() => publish(queue, { ...commit, version: 4 })).toThrow(/Conflicting/);
  const persisted = JSON.stringify(db.prepare("SELECT * FROM webhook_outbox").all());
  expect(persisted).not.toContain("private");
  expect(await queue.dispatchNext()).toBe("delivered");
  expect(authorize).toHaveBeenCalledExactlyOnceWith(route, metadata);
  expect(lookup.mock.invocationCallOrder[0]).toBeLessThan(authorize.mock.invocationCallOrder[0]);
  const [body, headers] = receiver.mock.calls[0];
  expect(JSON.parse(body)).toEqual(metadata);
  expect(verifyWebhook(body, headers, keys, now)).toEqual({ dedupKey: id, event: metadata });
  expect(publish(queue)).toBe(id);
  expect(queue.requeue(commit.eventId)).toBe(false);
  expect(await queue.dispatchNext()).toBe("idle");
});

it("persists across reopen and isolates subscriptions, generations and endpoints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-webhook-"));
  const file = join(dir, "outbox.sqlite");
  db.close();
  try {
    db = new DatabaseSync(file);
    const id = publish(createWebhookOutbox(db, host)!);
    db.close();
    db = new DatabaseSync(file);
    for (const patch of [{ subscriptionId: "other" }, { epoch: "new" }, { endpoint: "https://other.example" }]) {
      const other = createWebhookOutbox(db, { ...host, ...patch })!;
      expect(await other.dispatchNext()).toBe("idle");
      expect(publish(other, { ...commit, epoch: patch.epoch ?? commit.epoch })).not.toBe(id);
    }
    expect(await createWebhookOutbox(db, host)!.dispatchNext()).toBe("delivered");
    expect(receiver.mock.calls[0][1]["webhook-id"]).toBe(id);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    db = new DatabaseSync(":memory:");
  }
});

it("allows out-of-order versions and deduplicates a lost acknowledgement across key rotation", async () => {
  const queue = createWebhookOutbox(db, host)!;
  publish(queue);
  publish(queue, { ...commit, eventId: "evt2", version: 4 });
  const received = new Map<string, number>();
  const rotated = { current: randomBytes(32) };
  let active = keys;
  receiver.mockReturnValueOnce(503).mockImplementation((body, headers) => {
    const verified = verifyWebhook(body, headers, active, now)!;
    if (received.has(verified.dedupKey)) return 200;
    received.set(verified.dedupKey, verified.event.version);
    if (verified.event.version === 3) throw new Error("lost ack");
    return 202;
  });
  expect(await queue.dispatchNext()).toBe("pending");
  expect(await queue.dispatchNext()).toBe("delivered");
  expect(await queue.dispatchNext()).toBe("idle");
  now += 1000;
  expect(await queue.dispatchNext()).toBe("pending");
  now += 2000;
  active = rotated;
  authorize.mockResolvedValue(rotated);
  expect(await queue.dispatchNext()).toBe("delivered");
  expect([...received.values()]).toEqual([4, 3]);
  expect(receiver.mock.calls.map(([body]) => JSON.parse(body).version)).toEqual([3, 4, 3, 3]);
  expect(receiver.mock.calls[3][1]["webhook-timestamp"]).not.toBe(receiver.mock.calls[2][1]["webhook-timestamp"]);
});

it("backs off exponentially, caps attempts, then manually requeues only DLQ entries", async () => {
  const queue = createWebhookOutbox(db, host)!;
  const id = publish(queue);
  receiver.mockReturnValueOnce(429).mockReturnValueOnce(408).mockReturnValue(503);
  for (const delay of [1000, 2000, 4000, 8000]) {
    expect(await queue.dispatchNext()).toBe("pending");
    expect(queue.requeue(commit.eventId)).toBe(false);
    now += delay - 1;
    expect(await queue.dispatchNext()).toBe("idle");
    now++;
  }
  expect(await queue.dispatchNext()).toBe("dead");
  now += 86_400_000;
  expect(await queue.dispatchNext()).toBe("idle");
  expect(receiver).toHaveBeenCalledTimes(5);
  expect(queue.deadLetters()).toEqual([{ ...metadata, attempts: 5, reason: "http-503" }]);
  const other = createWebhookOutbox(db, { ...host, workspaceId: "other" })!;
  expect(other.deadLetters()).toEqual([]);
  expect(other.requeue(commit.eventId)).toBe(false);
  expect(queue.requeue(commit.eventId)).toBe(true);
  expect(queue.requeue(commit.eventId)).toBe(false);
  receiver.mockReturnValue(200);
  expect(await queue.dispatchNext()).toBe("delivered");
  expect(queue.deadLetters()).toEqual([]);
  expect(receiver.mock.calls.map(([, headers]) => headers["webhook-id"])).toEqual(Array(6).fill(id));
});

it("fails closed on authorization outages, revocation, redirects and DNS changes even after manual replay", async () => {
  const queue = createWebhookOutbox(db, host)!;
  publish(queue);
  authorize.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce(null);
  expect(await queue.dispatchNext()).toBe("pending");
  now += 1000;
  expect(await queue.dispatchNext()).toBe("dead");
  expect(queue.deadLetters()[0].reason).toBe("denied");
  expect(request).not.toHaveBeenCalled();
  queue.requeue(commit.eventId);
  receiver.mockReturnValue(302);
  expect(await queue.dispatchNext()).toBe("dead");
  expect(queue.deadLetters()[0].reason).toBe("http-302");
  queue.requeue(commit.eventId);
  lookup.mockResolvedValueOnce([{ address: "169.254.169.254" }]);
  expect(await queue.dispatchNext()).toBe("dead");
  expect(queue.deadLetters()[0].reason).toBe("unsafe");
  expect(request).toHaveBeenCalledTimes(1);
});

it("leases atomically, fences a stalled worker after recovery and keeps the newer result", async () => {
  const first = createWebhookOutbox(db, host)!;
  const second = createWebhookOutbox(db, host)!;
  publish(first);
  let resume!: () => void;
  const stalled = new Promise<void>(resolve => { resume = resolve; });
  lookup.mockImplementationOnce(async () => {
    await stalled;
    return [{ address: "1.1.1.1" }];
  });
  const lost = first.dispatchNext();
  expect(await second.dispatchNext()).toBe("idle");
  now += 30_000;
  expect(await second.dispatchNext()).toBe("delivered");
  resume();
  expect(await lost).toBe("superseded");
  expect(receiver).toHaveBeenCalledTimes(1);
  expect(await first.dispatchNext()).toBe("idle");
});

it("quarantines a lost final lease without an unbounded sixth attempt", async () => {
  const queue = createWebhookOutbox(db, host)!;
  publish(queue);
  let resume!: () => void;
  const stalled = new Promise<void>(resolve => { resume = resolve; });
  lookup.mockImplementation(async () => {
    await stalled;
    return [{ address: "1.1.1.1" }];
  });
  const workers = [];
  for (let i = 0; i < 5; i++) {
    workers.push(queue.dispatchNext());
    now += 30_000;
  }
  expect(await queue.dispatchNext()).toBe("idle");
  expect(queue.deadLetters()).toEqual([{ ...metadata, attempts: 5, reason: "expired" }]);
  resume();
  expect(await Promise.all(workers)).toEqual(Array(5).fill("superseded"));
  expect(request).not.toHaveBeenCalled();
});
