import { ATTACHMENT_MAX_BYTES, isAttachmentReference, parseAssetURL } from "../../shared/assets";
import type { DatabaseSettings } from "../../shared/types";
import { idbRequest } from "./indexeddb";
export class AssetInputError extends Error {}

export type WebAsset = { id: string; name: string; mime: string; size: number; sha256: string; blob: Blob };
export const imageMimeTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const genericMime = "application/octet-stream";

export function safeDownloadName(name: string) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 180).replace(/[.\s]+$/g, "") || "Folio";
}

export function checkAttachmentSize(size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > ATTACHMENT_MAX_BYTES)
    throw new AssetInputError("添付は 20 MB までです。元の添付を保持しています。");
}

export async function sha256(blob: Blob) {
  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function rasterType(blob: Blob) {
  const bytes = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const at = (start: number, ...values: number[]) => values.every((v, i) => bytes[start + i] === v);
  const textAt = (start: number, text: string) => at(start, ...[...text].map((v) => v.charCodeAt(0)));
  if (at(0, 137, 80, 78, 71, 13, 10, 26, 10)) return "image/png";
  if (at(0, 255, 216, 255)) return "image/jpeg";
  if (textAt(0, "GIF87a") || textAt(0, "GIF89a")) return "image/gif";
  if (textAt(0, "RIFF") && textAt(8, "WEBP")) return "image/webp";
  return null;
}

export async function prepareAsset(file: Blob & { name: string }): Promise<WebAsset> {
  checkAttachmentSize(file.size);
  const raster = await rasterType(file);
  const declared = file.type.toLowerCase();
  if (imageMimeTypes.some((mime) => mime === declared) && declared !== raster)
    throw new AssetInputError("画像の MIME と内容が一致しません。元の添付を保持しています。");
  const mime = raster && (declared === raster || declared === "" || declared === genericMime) ? raster : genericMime;
  const blob = file.slice(0, file.size, mime);
  return { id: crypto.randomUUID(), name: safeDownloadName(file.name), size: blob.size, mime, sha256: await sha256(blob), blob };
}

export function validAssetMetadata(asset: WebAsset, id: string) {
  return asset?.id === id && isAttachmentReference(`folio-asset://${id}`) &&
    typeof asset.name === "string" && asset.name === safeDownloadName(asset.name) &&
    (asset.mime === genericMime || imageMimeTypes.some((mime) => mime === asset.mime)) &&
    Number.isSafeInteger(asset.size) && asset.size >= 0 && asset.size <= ATTACHMENT_MAX_BYTES &&
    typeof asset.sha256 === "string" && /^[a-f0-9]{64}$/.test(asset.sha256) &&
    asset.blob instanceof Blob && asset.blob.size === asset.size && asset.blob.type === asset.mime;
}

export async function verifyAsset(asset: WebAsset, id: string) {
  if (!validAssetMetadata(asset, id) || (asset.mime !== genericMime && await rasterType(asset.blob) !== asset.mime) ||
      await sha256(asset.blob) !== asset.sha256)
    throw new AssetInputError("添付データが見つからないか破損しています。");
  return asset;
}

export function assetId(url: string) {
  if (!isAttachmentReference(url)) throw new AssetInputError("添付参照の形式が不正です。");
  return parseAssetURL(url)!;
}

type AssetReference = { id: string; image: boolean };

function collect(value: unknown, to: Map<string, AssetReference>, image = false) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (/^blob:/i.test(trimmed)) throw new AssetInputError("添付の一時 Blob URL は保存できません。");
  if (/^folio-asset:/i.test(trimmed)) {
    const id = assetId(value);
    to.set(id, { id, image: image || to.get(id)?.image === true });
  }
}

export function recordAttachmentUrls(settings: DatabaseSettings, values: Record<string, unknown>) {
  return settings.properties.flatMap((property) => {
    if (property.type !== "attachment" || !Object.hasOwn(values, property.id) || values[property.id] == null) return [];
    const url = values[property.id];
    if (!isAttachmentReference(url)) throw new AssetInputError("添付参照の形式が不正です。");
    return [url];
  });
}

// Inspect structured fields, not prose: docs' text, titles and names can mention URLs.
export function assetReferences(root: unknown, attachments: Iterable<string> = []) {
  const refs = new Map<string, AssetReference>();
  for (const url of attachments) collect(url, refs);
  const stack = [root];
  const visited = new WeakSet<object>();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object" || visited.has(node)) continue;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
      continue;
    }
    const { attrs, cover, properties, rows } = node as Record<string, unknown>;
    collect(cover, refs, true);
    if (attrs && typeof attrs === "object") {
      const a = attrs as Record<string, unknown>;
      collect(a.src, refs, (node as { type?: string }).type === "image");
      collect(a.href, refs);
    }
    if (Array.isArray(properties) && Array.isArray(rows) && properties.every((property) => property && typeof property.id === "string")) {
      for (const row of rows) if (row?.values && typeof row.values === "object") {
        for (const url of recordAttachmentUrls({ properties } as DatabaseSettings, row.values)) collect(url, refs);
      }
    }
    for (const child of Object.values(node)) if (child && typeof child === "object") stack.push(child);
  }
  return refs.values();
}

export async function requireAssetReferences(tx: IDBTransaction, input: unknown, attachments?: Iterable<string>) {
  const refs = [...assetReferences(input, attachments)];
  await Promise.all(refs.map(async ({ id, image }) => {
    const asset = await idbRequest<WebAsset>(tx.objectStore("assets").get(id));
    if (!validAssetMetadata(asset, id) || (image && !asset.mime.startsWith("image/")))
      throw new AssetInputError("登録済みの添付を確認できません。元の参照を保持しています。");
  }));
}

export function encodeBase64(bytes: Uint8Array) {
  const chunks: string[] = [];
  // Each chunk starts on a complete Base64 quantum.
  for (let offset = 0; offset < bytes.length; offset += 24_576)
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576))));
  return chunks.join("");
}

export function decodeBase64(text: string) {
  const bytes = Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  if (encodeBase64(bytes) !== text) throw new Error("添付の符号化が不正です。");
  return bytes;
}
