import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { committed, metadata, subscription, type WebhookCommit, type WebhookHost } from "./contract";
import { postWebhook, webhookUrl } from "./https";
import { signWebhook } from "./signature";

export { verifyWebhook } from "./signature";
export type { Subscription, WebhookCommit, WebhookEvent, WebhookHost, WebhookKeys } from "./contract";

const maxAttempts = 5;
const leaseMs = 30_000;
const hash = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

type Outcome = { state: "pending" | "delivered" | "dead"; reason: string | null };

function outcome(result: number | "denied" | "unsafe"): Outcome {
  if (typeof result !== "number") return { state: "dead", reason: result };
  if (result >= 200 && result < 300) return { state: "delivered", reason: null };
  const retry = result === 0 || result === 408 || result === 429 || result >= 500;
  return { state: retry ? "pending" : "dead", reason: `http-${result}` };
}

// Local authority adapter. Provision before writes; the caller owns the connection
// and rolls back the whole UI/API mutation on any enqueue error.
export function createWebhookOutbox(db: DatabaseSync, host?: WebhookHost) {
  if (host?.enabled !== true) return null;
  const destination = Object.freeze(subscription.parse(host));
  const { workspaceId, epoch, subscriptionId, endpoint } = destination;
  const route = hash([workspaceId, epoch, subscriptionId, webhookUrl(endpoint).href]);
  const deliveryId = (eventId: string) => hash([route, eventId]);
  const { authorize, now: clock = Date.now } = host;
  function now() {
    const time = clock();
    if (!Number.isSafeInteger(time) || time < 0 || time > Number.MAX_SAFE_INTEGER - leaseMs)
      throw new Error("Invalid webhook clock");
    return time;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_outbox (
      route TEXT NOT NULL, eventId TEXT NOT NULL, type TEXT NOT NULL, targetId TEXT NOT NULL,
      version INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      dueAt INTEGER NOT NULL, lease TEXT, reason TEXT, PRIMARY KEY (route, eventId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS webhook_due ON webhook_outbox(route, state, dueAt);
  `);

  function enqueue(input: WebhookCommit) {
    if (!db.isTransaction) throw new Error("Webhook enqueue requires the authority transaction");
    const event = committed.parse(input);
    if (event.workspaceId !== workspaceId || event.epoch !== epoch) throw new Error("Wrong webhook scope");
    const { eventId, type, targetId, version } = event;
    const inserted = db.prepare(`
      INSERT INTO webhook_outbox (route, eventId, type, targetId, version, dueAt)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(route, eventId) DO NOTHING
    `).run(route, eventId, type, targetId, version, now());
    if (!inserted.changes && !db.prepare(`
      SELECT 1 FROM webhook_outbox WHERE route=? AND eventId=? AND type=? AND targetId=? AND version=?
    `).get(route, eventId, type, targetId, version)) throw new Error("Conflicting webhook event");
    return deliveryId(eventId);
  }

  function requireCommitted() {
    if (db.isTransaction) throw new Error("Cannot dispatch inside a transaction");
  }

  async function dispatchNext() {
    requireCommitted();
    const start = now();
    const lease = randomUUID();
    // Crash recovery counts a lost acknowledgement against the same retry budget.
    db.prepare(`
      UPDATE webhook_outbox SET state='dead', reason='expired', lease=NULL
      WHERE route=? AND state='pending' AND dueAt<=? AND attempts>=?
    `).run(route, start, maxAttempts);
    const row = db.prepare(`
      UPDATE webhook_outbox SET lease=?, attempts=attempts+1, dueAt=? WHERE rowid=(
        SELECT rowid FROM webhook_outbox WHERE route=? AND state='pending' AND dueAt<=? AND attempts<?
        ORDER BY dueAt, rowid LIMIT 1
      ) RETURNING eventId, type, targetId, version, attempts
    `).get(lease, start + leaseMs, route, start, maxAttempts);
    if (!row) return "idle";

    const { attempts, ...fields } = row;
    let result: Outcome;
    const parsed = metadata.safeParse(fields);
    if (!parsed.success) {
      result = { state: "dead", reason: "invalid" };
    } else {
      const event = Object.freeze(parsed.data);
      try {
        result = outcome(await postWebhook(endpoint, async () => {
          const keys = await authorize(destination, event);
          if (!keys) return null;
          requireCommitted();
          const time = now();
          if (time >= start + leaseMs || !db.prepare(`
            SELECT 1 FROM webhook_outbox WHERE route=? AND eventId=? AND lease=?
          `).get(route, event.eventId, lease)) throw new Error("Expired webhook lease");
          return signWebhook(event, deliveryId(event.eventId), keys, time);
        }));
      } catch {
        result = { state: "pending", reason: "unavailable" };
      }
    }
    requireCommitted();
    const attempt = Number(attempts);
    if (result.state === "pending" && attempt >= maxAttempts) result.state = "dead";
    const due = result.state === "pending" ? now() + 1000 * 2 ** (attempt - 1) : 0;
    const updated = db.prepare(`
      UPDATE webhook_outbox SET state=?, reason=?, dueAt=?, lease=NULL
      WHERE route=? AND eventId=? AND lease=?
    `).run(result.state, result.reason, due, route, row.eventId, lease);
    return updated.changes ? result.state : "superseded";
  }

  function deadLetters() {
    return db.prepare(`
      SELECT eventId, type, targetId, version, attempts, reason FROM webhook_outbox
      WHERE route=? AND state='dead' ORDER BY rowid
    `).all(route);
  }

  function requeue(eventId: string) {
    return db.prepare(`
      UPDATE webhook_outbox SET state='pending', attempts=0, reason=NULL, dueAt=?
      WHERE route=? AND eventId=? AND state='dead'
    `).run(now(), route, eventId).changes === 1;
  }

  return { enqueue, dispatchNext, deadLetters, requeue };
}
