import { CollaborationError } from "../../collaboration/runtime/contract";
import { failure, type SyncFailure } from "../protocol/contract";

export class Rejected extends Error {
  constructor(readonly response: SyncFailure | {
    status: 401; body: { code: "reauthenticate"; retryable: false };
  }) { super(response.body.code); }
}

export function reject(code: SyncFailure["body"]["code"] | "reauthenticate"): never {
  throw new Rejected(code === "reauthenticate"
    ? { status: 401, body: { code, retryable: false } } : failure(code));
}

export function parse<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof CollaborationError && error.code === "JSON_LIMIT") reject("payload_too_large");
    reject("invalid_request");
  }
}

// Do not trust Content-Length, including on private Storage responses.
export async function boundedBody(message: Request | Response, limit: number) {
  const length = message.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) reject("payload_too_large");
  const reader = message.body?.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        reject("payload_too_large");
      }
      chunks.push(chunk.value);
    }
  }
  return new Blob(chunks);
}
