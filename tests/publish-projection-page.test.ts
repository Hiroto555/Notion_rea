import { expect, it } from "vitest";
import { applyCloudChange, diffCloudContent, initialCloudState, type CloudState } from "../src/cloud-sync/diff";
import { projectPublicPage, type PublicationRequest } from "../src/publish/projection";
import { buildSyncedBlockNode } from "../src/renderer/synced-blocks";
import type { Doc } from "../src/shared/types";
import { fileId, fixture } from "./fixtures/cloud-content";

const identity = { workspaceId: "PRIVATE-workspace", epoch: "PRIVATE-epoch" };
const scope = { enabled: true, ...identity, head: 0, pageId: "root", pageVersion: 1 } as const;
const imageId = "10000000-0000-4000-8000-000000000001";
const hiddenId = "20000000-0000-4000-8000-000000000002";
const image = { id: imageId, sha256: "a".repeat(64) };
const hidden = { id: hiddenId, sha256: "b".repeat(64) };

function paragraph(text: string): Doc {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

function link(text: string, href: string): Doc {
  return { type: "text", text, marks: [{ type: "link", attrs: { href } }, { type: "bold" }] };
}

function workspace(secret = "PRIVATE") {
  const { content } = fixture();
  const [root, database, parent, child] = content.pages;
  root.title = "公開ページ";
  root.icon = secret + "-icon";
  root.cover = "folio-asset://" + hiddenId;
  database.title = secret + "-child";
  database.doc = { type: "doc", content: [paragraph(secret + "-child-body")] };
  child.title = secret + "-target";
  parent.title = secret + "-parent";
  content.members[1].values.amount = 987654321;
  content.databases[0].relations.rollups[0].name = secret + "-sum";
  content.databases[0].formulas[0].name = secret + "-formula";
  content.pageMetadata.push({
    pageId: root.id, tags: [secret + "-tag"],
    comments: [{
      id: "c", pageId: root.id, body: secret + "-comment", quote: secret + "-quote", createdAt: 1,
      resolved: false, replies: [{ id: "r", body: secret + "-reply", createdAt: 2 }],
    }],
  });
  content.versions.push({
    id: "30000000-0000-4000-8000-000000000003", pageId: root.id, createdAt: 1,
    title: secret + "-old", doc: { type: "doc", content: [paragraph(secret + "-history")] }, database: null,
  });
  const block = { id: "sync-id", name: secret + "-name", content: secret + "-expansion", updatedAt: 1 };
  content.syncedBlocks.push({ ...block, content: secret + "-definition" });
  const expanded = buildSyncedBlockNode(block);
  expanded.content![0].content = [
    { type: "text", text: block.name + " [SY" },
    { type: "text", text: "NC:sync-id]", marks: [{ type: "italic" }] },
  ];
  expanded.content!.push({ type: "image", attrs: { src: "folio-asset://" + hiddenId } });
  content.assets[0].name = secret + "-name.txt";
  content.assets.push(
    { ...image, size: 19, mime: "image/png", name: secret + "-image.png" },
    { ...hidden, size: 25, mime: "image/png", name: secret + "-hidden.png" },
  );
  root.doc = { type: "doc", content: [
    { type: "paragraph", attrs: { id: secret + "-block" }, content: [
      link(child.title, "folio-page://child"), link(secret + "-label", "https://example.org/" + secret),
      { type: "text", text: "本文", marks: [{ type: "bold" }] },
      link(secret + "-missing", "folio-page://missing"),
    ] },
    { type: "blockquote", content: [expanded] },
    { type: "image", attrs: { src: "https://example.org/" + secret, alt: secret + "-remote" } },
    { type: "image", attrs: { src: "folio-asset://" + imageId, alt: secret + "-alt", title: secret + "-title" } },
    { type: "paragraph", content: [link(secret + "-filename", "folio-asset://" + fileId)] },
    { type: "image", attrs: { src: "folio-asset://" + imageId } },
    { type: "callout", attrs: { tone: "tip" }, content: [paragraph("補足")] },
  ] };
  return content;
}

function snapshot() {
  return initialCloudState(identity, workspace());
}

function outputs(state: CloudState, options: PublicationRequest = scope) {
  const result = projectPublicPage(state, options)!;
  expect(JSON.parse(result.json)).toEqual(result.preview);
  for (const value of [result.html, JSON.stringify(result.ogp), result.json, JSON.stringify(result)]) {
    expect(value).not.toMatch(/PRIVATE|987654321|folio-|https:|sync-id|\[SYNC:|[0-9a-f]{8}-[0-9a-f]{4}|[a-f0-9]{64}/i);
  }
  return { html: result.html, ogp: result.ogp, json: result.json };
}

it("is off by default and does not read the source while disabled", () => {
  const state = snapshot();
  state.entities.length = 0;
  expect(projectPublicPage(state)).toBeNull();
  expect(projectPublicPage(state, { enabled: false })).toBeNull();
  expect(projectPublicPage(state, { ...scope, enabled: 1 } as unknown as PublicationRequest)).toBeNull();
});

it("projects only the authorized body, even if private data changes or disappears", () => {
  const result = outputs(snapshot());
  expect(JSON.parse(result.json)).toEqual({
    title: "公開ページ",
    blocks: [{ type: "paragraph", text: "本文" }, { type: "paragraph", text: "補足" }],
  });
  expect(result.ogp).toEqual({ "og:title": "公開ページ", "og:description": "本文 補足" });
  expect(result.html).toContain("<h1>公開ページ</h1><p>本文</p><p>補足</p>");
  const changed = workspace("OTHER");
  changed.syncedBlocks = [];
  changed.versions = [];
  changed.pageMetadata = [];
  changed.members[1].values.amount = 999;
  expect(outputs(initialCloudState(identity, changed))).toEqual(result);
  const minimal = fixture().content;
  minimal.pages[0].title = "公開ページ";
  minimal.pages[0].doc.content!.push(paragraph("補足"));
  expect(outputs(initialCloudState(identity, minimal))).toEqual(result);
});

it("never expands a database's relations, rows, aggregates or attachments", () => {
  const content = workspace();
  content.pages[1].title = "公開DB";
  content.pages[1].doc = { type: "doc", content: [paragraph("概要")] };
  const result = outputs(initialCloudState(identity, content), { ...scope, pageId: "db" });
  expect(JSON.parse(result.json)).toEqual({ title: "公開DB", blocks: [{ type: "paragraph", text: "概要" }] });
  expect(result.html).not.toContain("金額");
});

it("keeps ordinary callouts with a repeat symbol but no sync marker", () => {
  const content = fixture().content;
  content.pages[0].doc.content = [
    { type: "callout", content: [paragraph("🔁 手順"), paragraph("もう一度試す")] },
  ];
  const { html, ogp, json } = outputs(initialCloudState(identity, content));
  expect(html).toContain("<p>🔁 手順</p><p>もう一度試す</p>");
  expect(ogp["og:description"]).toBe("🔁 手順 もう一度試す");
  expect(JSON.parse(json).blocks).toHaveLength(2);
});

it("omits an expanded block even if the legacy ID contains brackets or the header has trailing spaces", () => {
  const content = workspace();
  const block = buildSyncedBlockNode({ ...content.syncedBlocks[0], id: "legacy[1]" });
  block.content![0].content![0].text += " ";
  content.pages[0].doc.content = [block];
  expect(JSON.parse(outputs(initialCloudState(identity, content)).json).blocks).toEqual([]);
});

it("has no fallback to raw text, cover or metadata when the whole body is private", () => {
  const content = workspace();
  const expanded = buildSyncedBlockNode(content.syncedBlocks[0]);
  content.pages[0].doc.content = [
    expanded, { type: "paragraph", content: [link("PRIVATE-title", "folio-page://db")] },
  ];
  const result = outputs(initialCloudState(identity, content), { ...scope, attachments: [hidden] });
  expect(JSON.parse(result.json).blocks).toEqual([]);
  expect(result.ogp["og:description"]).toBe("");
  expect(result.html).toContain("<body><h1>公開ページ</h1></body>");
});

it("does not follow the latest page when the cloud version changes without a revision bump", () => {
  const base = snapshot();
  const published = projectPublicPage(base, scope)!;
  const next = workspace();
  next.pages[0].title = "新しい版";
  const operation = diffCloudContent(base, next, { deviceId: "test", operationId: "update" })!;
  const updated = applyCloudChange(base, { sequence: 1, operation });
  expect(() => projectPublicPage(updated, scope)).toThrow("Invalid publication scope");
  expect(() => projectPublicPage(updated, { ...scope, head: 1 })).toThrow("Invalid publication scope");
  expect(projectPublicPage(updated, { ...scope, head: 1, pageVersion: 2 })!.preview.title).toBe("新しい版");
  expect(published.preview.title).toBe("公開ページ");
});

it("pins only visible, opted-in assets by first use, not by grant order or filename", () => {
  const state = snapshot();
  const { sha256 } = workspace().assets[0];
  const file = { id: fileId, sha256 };
  const options = { ...scope, attachments: [hidden, file, image] };
  const result = projectPublicPage(state, options)!;
  expect(projectPublicPage(state, scope)!.manifest().attachments).toEqual([]);
  expect(result.manifest()).toEqual({
    ...identity, head: 0, pageId: "root", pageVersion: 1, revision: 2,
    attachments: [
      { ...image, size: 19, mime: "image/png" },
      { ...file, size: workspace().assets[0].size, mime: "application/octet-stream" },
    ],
  });
  expect(result.preview.blocks.slice(1, 4)).toEqual([
    { type: "image", slot: 0 }, { type: "file", slot: 1 }, { type: "image", slot: 0 },
  ]);
  expect(result.html.match(/data-attachment="\d+"/g)).toEqual([
    'data-attachment="0"', 'data-attachment="1"', 'data-attachment="0"',
  ]);
  expect(outputs(state, options)).toEqual(outputs(state, { ...scope, attachments: [image, file] }));
  const partial = outputs(state, { ...scope, attachments: [file] });
  expect(partial.html).not.toContain("画像");
  expect(partial.html).toContain('data-attachment="0">添付ファイル');
});

it("detaches and freezes the preview, artifacts, scope and manifest without mutating input", () => {
  const state = snapshot();
  const options = { ...scope, attachments: [{ ...image }] };
  const before = structuredClone({ state, options });
  const result = projectPublicPage(state, options)!;
  expect({ state, options }).toEqual(before);
  const original = JSON.stringify(result);
  const pin = result.manifest();
  state.entities.length = 0;
  options.attachments[0].sha256 = hidden.sha256;
  options.attachments.length = 0;
  expect(result.manifest().attachments[0].sha256).toBe(image.sha256);
  for (const value of [result, result.ogp, result.preview, result.preview.blocks, ...result.preview.blocks,
    pin, pin.attachments, ...pin.attachments]) expect(Object.isFrozen(value)).toBe(true);
  expect(JSON.stringify(result)).toBe(original);
});

it.each([
  { head: 1 }, { epoch: "old" }, { workspaceId: "other" }, { pageId: "missing" }, { pageVersion: 2 },
  { includeChildren: true }, { attachments: [image, image] }, { attachments: [{ ...image, sha256: hidden.sha256 }] },
  { attachments: [{ ...image, id: "40000000-0000-4000-8000-000000000004" }] },
])("refuses stale, ambiguous or widened publication scope: %j", change => {
  const state = snapshot();
  expect(() => projectPublicPage(state, { ...scope, ...change })).toThrow("Invalid publication scope");
});

it.each([["root", "root"], ["root", "db"], ["db", "child"], ["parent", "child"]])(
  "refuses publication under trashed %s (target %s)", (deleted, pageId) => {
    const content = workspace();
    content.pages.find(page => page.id === deleted)!.deletedAt = 0;
    const state = initialCloudState(identity, content);
    expect(() => projectPublicPage(state, { ...scope, pageId })).toThrow("Invalid publication scope");
  },
);

it("escapes titles and authored text in HTML/metadata and keeps preview and JSON identical", () => {
  const content = fixture().content;
  const title = `<公開 & "引用" '例'>`;
  content.pages[0].title = title;
  content.pages[0].doc.content = [
    { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "A&B" }] },
    { type: "paragraph", content: [{ type: "text", text: '"見出し"' }, { type: "hardBreak" },
      { type: "text", text: "</script>" }] },
    { ...paragraph("日".repeat(139) + "🌏後"), type: "codeBlock" },
  ];
  const { html, ogp, json } = outputs(initialCloudState(identity, content));
  expect(html).toContain('property="og:title" content="&lt;公開 &amp; &quot;引用&quot; &#39;例&#39;&gt;"');
  expect(html).toContain("<h2>A&amp;B</h2><p>&quot;見出し&quot;<br>&lt;/script&gt;</p><pre><code>");
  expect(html).toContain('name="robots" content="noindex"');
  expect(html + json).not.toContain("</script>");
  expect(ogp["og:title"]).toBe(title);
  expect(ogp["og:description"]).toBe('A&B "見出し" </script> ' + "日".repeat(139) + "🌏");
});
