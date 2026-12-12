import { createHmac, timingSafeEqual } from "node:crypto";
import { metadata, type WebhookEvent, type WebhookKeys } from "./contract";

const deliveryId = /^[a-f0-9]{64}$/;
const maxSkewSeconds = 300;

function seconds(now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid webhook clock");
  return Math.floor(now / 1000);
}

function macs(keys: WebhookKeys, id: string, timestamp: string, body: string) {
  const active = keys.previous === undefined ? [keys.current] : [keys.current, keys.previous];
  return active.map(key => {
    if (!(key instanceof Uint8Array) || key.byteLength < 32) throw new Error("Invalid webhook key");
    return createHmac("sha256", key).update(`v1.${id}.${timestamp}.${body}`).digest();
  });
}

export function signWebhook(event: WebhookEvent, id: string, keys: WebhookKeys, now = Date.now()) {
  if (!deliveryId.test(id)) throw new Error("Invalid delivery ID");
  const body = JSON.stringify(metadata.parse(event));
  const timestamp = String(seconds(now));
  const signatures = macs(keys, id, timestamp, body).map(mac => "v1=" + mac.toString("hex"));
  return {
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": signatures.join(","),
    },
  };
}

// Verify the original UTF-8 body before parsing. Uniquely insert dedupKey in the
// same transaction as receiver effects; versions can arrive out of order.
export function verifyWebhook(body: string, headers: Readonly<Record<string, string | undefined>>,
  keys: WebhookKeys, now = Date.now()) {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signature = headers["webhook-signature"];
  if (typeof body !== "string" || body.length > 1024 ||
      typeof id !== "string" || !deliveryId.test(id) ||
      typeof timestamp !== "string" || !/^(0|[1-9]\d{0,12})$/.test(timestamp) ||
      typeof signature !== "string" || !/^v1=[a-f0-9]{64}(,v1=[a-f0-9]{64})?$/.test(signature))
    return null;
  try {
    if (Math.abs(seconds(now) - Number(timestamp)) > maxSkewSeconds) return null;
    const provided = signature.split(",").map(value => Buffer.from(value.slice(3), "hex"));
    let valid = false;
    for (const expected of macs(keys, id, timestamp, body)) {
      for (const mac of provided) valid = timingSafeEqual(expected, mac) || valid;
    }
    if (!valid) return null;
    return { dedupKey: id, event: metadata.parse(JSON.parse(body)) };
  } catch {
    return null;
  }
}
