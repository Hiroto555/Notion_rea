import { z } from "zod";
import { entityIndex, targetKey, validateCloudState, type CloudState } from "../cloud-sync/diff";
import type { Doc } from "../shared/types";

type PublicBlock =
  | Readonly<{ type: "paragraph" | "heading" | "codeBlock"; text: string }>
  | Readonly<{ type: "image" | "file"; slot: number }>;

type PublicPreview = Readonly<{ title: string; blocks: readonly PublicBlock[] }>;

const request = z.strictObject({
  enabled: z.literal(true),
  workspaceId: z.string().min(1),
  epoch: z.string().min(1),
  head: z.int().nonnegative(),
  pageId: z.string().min(1),
  pageVersion: z.int().positive(),
  attachments: z.array(z.strictObject({ id: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).default([]),
});

export type PublicationRequest = z.input<typeof request> | { enabled: false };

function requireScope(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid publication scope or version");
}

function selectPage(snapshot: CloudState, scope: z.output<typeof request>) {
  const { workspaceId, epoch, head, pageId, pageVersion } = scope;
  requireScope(snapshot.workspaceId === workspaceId && snapshot.epoch === epoch && snapshot.head === head);
  const index = entityIndex(snapshot.entities);
  const lookup = (kind: "pages" | "members" | "assets", id: string) => index.get(targetKey({ kind, id }));
  const source = lookup("pages", pageId);
  requireScope(source?.version === pageVersion && source.value && "revision" in source.value);

  // A live row can still be under a trashed page, parent record or database.
  let current = source.value;
  while (true) {
    requireScope(current.deletedAt === null);
    const member = lookup("members", current.id)?.value;
    const parentId = member && "databasePageId" in member
      ? member.parentRecordId ?? member.databasePageId : current.parentId;
    if (parentId === null) break;
    const parent = lookup("pages", parentId)?.value;
    requireScope(parent && "revision" in parent);
    current = parent;
  }

  const approved = new Map<string, Readonly<{ id: string; sha256: string; size: number; mime: string }>>();
  for (const { id, sha256 } of scope.attachments) {
    const asset = lookup("assets", id)?.value;
    const url = `folio-asset://${id}`;
    requireScope(!approved.has(url) && asset && "sha256" in asset && asset.sha256 === sha256);
    approved.set(url, Object.freeze({ id, sha256, size: asset.size, mime: asset.mime }));
  }
  return { page: source.value, approved };
}

function projectBody(doc: Doc, attachment: (url: unknown, type: "image" | "file") => PublicBlock | undefined) {
  const blocks: PublicBlock[] = [];
  function visit(node: Doc) {
    const children = node.content ?? [];
    switch (node.type) {
      case "callout":
        // Synced blocks store the expanded body inline. The marker can span marks
        // and outlive its definition; never descend into that callout.
        if (children.some(child => {
          const line = child.content?.map(part => part.text).join("") ?? "";
          return line.includes("[SYNC:") || line.startsWith("🔁 ");
        })) return;
        children.forEach(visit);
        return;
      case "doc":
      case "blockquote":
      case "bulletList":
      case "orderedList":
      case "listItem":
      case "taskList":
      case "taskItem":
      case "details":
      case "detailsContent":
      case "table":
      case "tableRow":
      case "tableHeader":
      case "tableCell":
        children.forEach(visit);
        return;
      case "image": {
        const image = attachment(node.attrs?.src, "image");
        if (image) blocks.push(image);
        return;
      }
      case "heading":
      case "detailsSummary":
      case "paragraph":
      case "codeBlock": {
        const type = node.type === "detailsSummary" ? "paragraph" : node.type;
        let text = "";
        function flush() {
          if (text) blocks.push(Object.freeze({ type, text }));
          text = "";
        }
        for (const part of children) {
          const link = part.marks?.find(mark => mark.type === "link");
          if (link) {
            // The text itself is often the private page title or original filename.
            const file = attachment(link.attrs?.href, "file");
            if (file) {
              flush();
              blocks.push(file);
            }
          } else if (part.type === "text") text += part.text;
          else if (part.type === "hardBreak") text += "\n";
        }
        flush();
      }
    }
  }
  visit(doc);
  return Object.freeze(blocks);
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function renderPublicPage(preview: PublicPreview) {
  const { title, blocks } = preview;
  const text = blocks.flatMap(block => "text" in block ? [block.text] : []).join(" ");
  const description = Array.from(text.replace(/\s+/g, " ").trim().slice(0, 320)).slice(0, 160).join("");
  const ogp = Object.freeze({ "og:title": title, "og:description": description });
  const meta = Object.entries(ogp).map(([key, value]) =>
    `<meta property="${key}" content="${escapeHtml(value)}">`).join("");
  const body = blocks.map(block => {
    if ("slot" in block) {
      const label = block.type === "image" ? "画像" : "添付ファイル";
      return `<span data-attachment="${block.slot}">${label}</span>`;
    }
    const safe = escapeHtml(block.text);
    if (block.type === "codeBlock") return `<pre><code>${safe}</code></pre>`;
    const tag = block.type === "heading" ? "h2" : "p";
    return `<${tag}>${safe.replaceAll("\n", "<br>")}</${tag}>`;
  }).join("");
  const heading = escapeHtml(title);
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex">` +
    `<title>${heading}</title>${meta}</head><body><h1>${heading}</h1>${body}</body></html>`;
  const json = JSON.stringify(preview).replaceAll("<", "\\u003c");
  return { html, ogp, json };
}

/** The caller supplies an authorized, committed snapshot, not a draft or a client ACL.
 * Source coordinates and hashes stay on the publisher side, outside public JSON. */
export function projectPublicPage(input: CloudState, options?: PublicationRequest) {
  if (options?.enabled !== true) return null;
  const parsed = request.safeParse(options);
  requireScope(parsed.success);
  const { workspaceId, epoch, head, pageId, pageVersion } = parsed.data;
  const { page, approved } = selectPage(validateCloudState(input), parsed.data);
  const slots = new Map<string, number>();
  const blocks = projectBody(page.doc, (url, type) => {
    if (typeof url !== "string" || !approved.has(url)) return;
    if (!slots.has(url)) slots.set(url, slots.size);
    return Object.freeze({ type, slot: slots.get(url)! });
  });
  const manifest = Object.freeze({
    workspaceId, epoch, head, pageId, pageVersion, revision: page.revision,
    attachments: Object.freeze(Array.from(slots.keys(), url => approved.get(url)!)),
  });
  const preview = Object.freeze({ title: page.title, blocks });
  return Object.freeze({ preview, ...renderPublicPage(preview), manifest: () => manifest });
}
