import { z } from "zod";
import type { CloudState } from "../../cloud-sync/diff";
import { projectPublicPage, type PublicationRequest } from "../projection";
import { deliver, type DeliveryPreview } from "./response";

type DeliveryOptions = { enabled: true; editorOrigin: string; publicOrigin: string } | { enabled: false };
type Pin = ReturnType<NonNullable<ReturnType<typeof projectPublicPage>>["manifest"]>;
const policy = z.strictObject({ expiresAt: z.int().positive(), noindex: z.boolean().default(true) });
type Release = z.output<typeof policy> & { preview: DeliveryPreview; pin: Pin };

function origin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.href !== url.origin + "/" || url.hostname.endsWith("."))
    throw new Error("Expected a bare HTTPS origin");
  return url.origin;
}

/** Single-process publisher. Only expose serve to the public host. The editor
 * supplies authorized committed snapshots and keeps the publication controls.
 * Expiration is an exclusive Unix timestamp in milliseconds. */
export function createPublicDelivery(options?: DeliveryOptions) {
  if (options?.enabled !== true) return null;
  const publicOrigin = origin(options.publicOrigin);
  if (publicOrigin === origin(options.editorOrigin)) throw new Error("Separate publication origin required");

  const pins = new WeakMap<DeliveryPreview, Pin>();
  const releases = new Map<string, Release>();

  function preview(state: CloudState, scope: PublicationRequest) {
    const projection = projectPublicPage(state, scope);
    if (!projection) throw new Error("Publication disabled");
    const { preview, html, ogp, json } = projection;
    const result = Object.freeze({ preview, html, ogp, json });
    pins.set(result, projection.manifest());
    return result;
  }

  function prepare(preview: DeliveryPreview, settings: z.input<typeof policy>): Release {
    const pin = pins.get(preview);
    if (!pin) throw new Error("Unknown publication preview");
    const parsed = policy.parse(settings);
    if (parsed.expiresAt <= Date.now()) throw new Error("Publication deadline must be in the future");
    return { preview, pin, ...parsed };
  }

  function active(url: string) {
    const release = releases.get(url);
    if (release && release.expiresAt <= Date.now()) {
      releases.delete(url);
      return;
    }
    return release;
  }

  function controls(url: string) {
    function update(preview: DeliveryPreview, settings: z.input<typeof policy>) {
      const next = prepare(preview, settings);
      const current = active(url);
      if (!current) throw new Error("Publication unavailable");
      const previous = current.pin;
      const { workspaceId, epoch, pageId, head, pageVersion } = next.pin;
      // Reusing the reviewed preview changes only the expiration and indexing policy.
      if (workspaceId !== previous.workspaceId || epoch !== previous.epoch || pageId !== previous.pageId ||
          (current.preview !== preview && (head <= previous.head || pageVersion <= previous.pageVersion)))
        throw new Error("Invalid publication update");
      releases.set(url, next);
    }
    return Object.freeze({ url, update, revoke: () => releases.delete(url) });
  }

  function publish(preview: DeliveryPreview, settings: z.input<typeof policy>) {
    // Also discard expired publications which have received no further requests.
    for (const url of releases.keys()) active(url);
    const url = `${publicOrigin}/p/${crypto.randomUUID()}`;
    releases.set(url, prepare(preview, settings));
    return controls(url);
  }

  return Object.freeze({ preview, publish, serve: (request: Request) => deliver(request, active) });
}
