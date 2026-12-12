import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signWebhook, verifyWebhook } from "../src/webhooks/signature";

const current = randomBytes(32);
const previous = randomBytes(32);
const keys = { current };
const id = "a".repeat(64);
const time = 1_800_000_000_000;
const event = { eventId: "event1", type: "page.updated", targetId: "page1", version: 2 } as const;

describe("webhook authentication", () => {
  it("binds the id, Unix seconds and exact body to HMAC-SHA256", () => {
    const { body, headers } = signWebhook(event, id, keys, time + 999);
    const expected = createHmac("sha256", current).update(`v1.${id}.1800000000.${body}`).digest("hex");
    expect(headers["webhook-signature"]).toBe("v1=" + expected);
    expect(verifyWebhook(body, headers, keys, time)).toEqual({ dedupKey: id, event });
    expect(verifyWebhook(body + " ", headers, keys, time)).toBeNull();
    expect(verifyWebhook(body, headers, { current: previous }, time)).toBeNull();
    for (const [key, value] of [
      ["webhook-signature", ""], ["webhook-signature", "v1=00"],
      ["webhook-signature", "v1=" + expected + ",junk"],
      ["webhook-signature", Array(3).fill("v1=" + expected).join(",")],
      ["webhook-id", "b".repeat(64)], ["webhook-timestamp", "1800000001"],
      ["webhook-timestamp", "01800000000"], ["webhook-timestamp", "1.8e9"],
    ]) expect(verifyWebhook(body, { ...headers, [key]: value }, keys, time)).toBeNull();
  });

  it("bounds clock skew in both directions and rejects invalid clocks", () => {
    const { body, headers } = signWebhook(event, id, keys, time);
    for (const delta of [-300, 300]) expect(verifyWebhook(body, headers, keys, time + delta * 1000)).toBeTruthy();
    for (const delta of [-301, 301, NaN, Infinity])
      expect(verifyWebhook(body, headers, keys, time + delta * 1000)).toBeNull();
  });

  it("allows an overlap, then retires the previous key without changing deduplication", () => {
    const both = { current, previous };
    const old = { current: previous };
    const { body, headers } = signWebhook(event, id, both, time);
    for (const receiver of [keys, both, old])
      expect(verifyWebhook(body, headers, receiver, time)?.dedupKey).toBe(id);
    const before = signWebhook(event, id, old, time);
    expect(verifyWebhook(body, before.headers, both, time)).toBeTruthy();
    expect(verifyWebhook(body, before.headers, keys, time)).toBeNull();
    expect(verifyWebhook(body, signWebhook(event, id, keys, time).headers, old, time)).toBeNull();
    expect(() => signWebhook(event, id, { current, previous: randomBytes(31) }, time)).toThrow();
    expect(verifyWebhook(body, headers, { current: randomBytes(0) }, time)).toBeNull();
  });

  it("rejects additional content even with a valid MAC", () => {
    const extra = { ...event, text: "private" };
    expect(() => signWebhook(extra, id, keys, time)).toThrow();
    const body = JSON.stringify(extra);
    const headers = signWebhook(event, id, keys, time).headers;
    headers["webhook-signature"] = "v1=" +
      createHmac("sha256", current).update(`v1.${id}.1800000000.${body}`).digest("hex");
    expect(verifyWebhook(body, headers, keys, time)).toBeNull();
  });
});
