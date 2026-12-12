import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyCloudChange, diffCloudContent, initialCloudState } from "../src/cloud-sync/diff";
import { createPublicDelivery } from "../src/publish/delivery";
import { buildSyncedBlockNode } from "../src/renderer/synced-blocks";
import type { Doc } from "../src/shared/types";
import { fileId, fixture } from "./fixtures/cloud-content";

const editorOrigin = "https://edit.example";
const publicOrigin = "https://public.example";
const config = { enabled: true, editorOrigin, publicOrigin } as const;
const identity = { workspaceId: "PRIVATE-workspace", epoch: "PRIVATE-epoch" };
const scope = { enabled: true, ...identity, head: 0, pageId: "root", pageVersion: 1 } as const;
const deadline = { expiresAt: 2_000 };
const suffixes = ["", ".ogp.json", ".json"];

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(1_000); });
afterEach(() => { vi.useRealTimers(); });

function delivery() {
  return createPublicDelivery(config)!;
}

function snapshots(pageId = "root", source = identity) {
  const { content } = fixture();
  const page = content.pages.find(row => row.id === pageId)!;
  page.title = "初版";
  const first = initialCloudState(source, content);
  page.title = "更新版";
  page.doc.content = [{ type: "paragraph", content: [{ type: "text", text: "新しい本文" }] }];
  const operation = diffCloudContent(first, content, { deviceId: "test", operationId: "change" })!;
  const second = applyCloudChange(first, { sequence: 1, operation });
  return { first, second, next: { ...scope, ...source, pageId, head: 1, pageVersion: 2 } };
}

function expectProtection(response: Response) {
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
  expect(response.headers.get("ETag")).toBeNull();
  expect(response.headers.get("Last-Modified")).toBeNull();
  expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  expect(response.headers.get("Set-Cookie")).toBeNull();
}

function expectUnavailable(response: Response) {
  expect(response.status).toBe(404);
  expect(response.body).toBeNull();
  expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
  expectProtection(response);
}

async function readAll(serve: ReturnType<typeof delivery>["serve"], url: string) {
  return Promise.all(suffixes.map(async suffix => {
    const request = new Request(url + suffix, { headers: { "If-None-Match": "*" } });
    const response = serve(request);
    expect(response.status).toBe(200);
    expectProtection(response);
    expect(response.headers.get("Content-Type")).toMatch(suffix ? /application\/json/ : /text\/html/);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    const head = serve(new Request(url + suffix, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect([...head.headers]).toEqual([...response.headers]);
    return response.text();
  }));
}

it("requires explicit opt-in and separate bare HTTPS origins", () => {
  expect(createPublicDelivery()).toBeNull();
  expect(createPublicDelivery({ enabled: false })).toBeNull();
  for (const invalid of [editorOrigin, "https://EDIT.example:443/", "http://public.example",
    "https://user@public.example", publicOrigin + "/pages", publicOrigin + "?x", publicOrigin + "#x"]) {
    expect(() => createPublicDelivery({ ...config, publicOrigin: invalid })).toThrow();
  }
  expect(() => createPublicDelivery({ ...config, editorOrigin: publicOrigin })).toThrow();
});

it("only publishes a preview actually generated here from the exact authorized snapshot", () => {
  const { preview, publish } = delivery();
  const { first, second, next } = snapshots();
  expect(() => preview(first, { enabled: false })).toThrow();
  expect(() => preview(second, scope)).toThrow();
  expect(() => preview(second, { ...next, pageVersion: 1 })).toThrow();
  expect(() => preview(first, { ...scope, epoch: "other" })).toThrow();
  const draft = preview(first, scope);
  expect(Object.isFrozen(draft)).toBe(true);
  expect(draft).not.toHaveProperty("manifest");
  expect(() => publish({ ...draft, html: "PRIVATE" }, deadline)).toThrow();
  expect(() => delivery().publish(draft, deadline)).toThrow();
  for (const expiresAt of [0, 1_000, 1_000.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    expect(() => publish(draft, { expiresAt })).toThrow();
});

it("keeps the reviewed version until an explicit atomic update on the same URL", async () => {
  const { preview, publish, serve } = delivery();
  const { first, second, next } = snapshots();
  const draft = preview(first, scope);
  first.entities.length = 0;
  const page = publish(draft, deadline);
  const newer = preview(second, next);
  const original = [draft.html, JSON.stringify(draft.ogp), draft.json];
  expect(await readAll(serve, page.url)).toEqual(original);
  for (const other of [snapshots("child"), snapshots("root", { ...identity, epoch: "other" }),
    snapshots("root", { ...identity, workspaceId: "other" })]) {
    expect(() => page.update(preview(other.second, other.next), deadline)).toThrow();
  }
  expect(() => page.update(newer, { expiresAt: 999 })).toThrow();
  expect(await readAll(serve, page.url)).toEqual(original);
  page.update(newer, { expiresAt: 3_000 });
  vi.setSystemTime(deadline.expiresAt);
  expect(() => page.update(draft, { expiresAt: 4_000 })).toThrow();
  const updated = await readAll(serve, page.url);
  expect(updated).toEqual([newer.html, JSON.stringify(newer.ogp), newer.json]);
  for (const body of updated) {
    expect(body).toContain("更新版");
    expect(body).not.toContain("初版");
  }
});

it.each(["expires", "revokes"])("%s all formats immediately and never revives that URL", async action => {
  const { preview, publish, serve } = delivery();
  const draft = preview(snapshots().first, scope);
  const page = publish(draft, deadline);
  vi.setSystemTime(deadline.expiresAt - 1);
  await readAll(serve, page.url);
  if (action === "expires") vi.setSystemTime(deadline.expiresAt);
  else expect(page.revoke()).toBe(true);
  for (const suffix of suffixes) {
    for (const method of ["GET", "HEAD"]) {
      expectUnavailable(serve(new Request(page.url + suffix, { method, headers: { "If-None-Match": "*" } })));
    }
  }
  vi.setSystemTime(1_000);
  expect(() => page.update(draft, deadline)).toThrow();
  expect(page.revoke()).toBe(false);
  const fresh = publish(draft, deadline);
  expect(fresh.url).not.toBe(page.url);
  expectUnavailable(serve(new Request(page.url)));
  await readAll(serve, fresh.url);
});

it("restricts delivery to issued URLs, without consulting editor credentials or forwarded hosts", () => {
  const { preview, publish, serve } = delivery();
  const { url } = publish(preview(snapshots().first, scope), deadline);
  expect(url).toMatch(/^https:\/\/public\.example\/p\/[a-f0-9-]{36}$/);
  for (const target of [url.replace(publicOrigin, editorOrigin), url.replace("https:", "http:"),
    url.replace(publicOrigin, publicOrigin + ".invalid"), url + "/", url + "?preview=1", url + ".manifest"]) {
    for (const suffix of suffixes)
      expectUnavailable(serve(new Request(target + suffix, { headers: { "X-Forwarded-Host": "public.example" } })));
  }
  for (const method of ["POST", "DELETE", "PUT", "OPTIONS"]) expectUnavailable(serve(new Request(url, { method })));
});

it("only indexes HTML on explicit opt-in and leaves the original preview noindex", async () => {
  const { preview, publish, serve } = delivery();
  const draft = preview(snapshots().first, scope);
  const page = publish(draft, { ...deadline, noindex: false });
  const html = serve(new Request(page.url));
  expect(html.headers.get("X-Robots-Tag")).toBe("index");
  expect(await html.text()).toBe(draft.html.replace('content="noindex"', 'content="index"'));
  expect(draft.html).toContain('name="robots" content="noindex"');
  for (const suffix of [".json", ".ogp.json"])
    expect(serve(new Request(page.url + suffix)).headers.get("X-Robots-Tag")).toBe("noindex");
  page.update(draft, deadline);
  expect((await readAll(serve, page.url))[0]).toBe(draft.html);
});

function mixedContent(secret: string, privateOnly: boolean) {
  const { content } = fixture();
  const [root, target] = content.pages;
  root.title = '公開 <例> & "引用"';
  target.title = secret + "-linked-page";
  target.doc.content = [{ type: "paragraph", content: [{ type: "text", text: secret + "-linked-body" }] }];
  content.pageMetadata.push({
    pageId: root.id, tags: [secret + "-tag"],
    comments: [{ id: "c", pageId: root.id, body: secret + "-comment", quote: secret + "-quote",
      createdAt: 1, resolved: false, replies: [{ id: "r", body: secret + "-reply", createdAt: 2 }] }],
  });
  const block = { id: "sync-1", name: secret + "-sync", content: secret + "-expanded", updatedAt: 1 };
  content.syncedBlocks.push({ ...block, content: secret + "-definition" });
  const callout = buildSyncedBlockNode(block);
  callout.content![0].content = [
    { type: "text", text: block.name + " [SY" },
    { type: "text", text: "NC:sync-1]", marks: [{ type: "bold" }] },
  ];
  const asset = content.assets[0];
  asset.name = secret + "-attachment.txt";
  const link = (text: string, href: string): Doc => ({
    type: "text", text, marks: [{ type: "italic" }, { type: "link", attrs: { href } }],
  });
  root.doc.content = [
    { type: "blockquote", content: [callout] },
    { type: "paragraph", content: [
      link(target.title, "folio-page://" + target.id),
      link(secret + "-unknown", "folio-page://missing"),
      link(asset.name, "folio-asset://" + fileId),
    ] },
    { type: "image", attrs: { src: "https://example.org/" + secret, alt: secret + "-alt" } },
  ];
  if (!privateOnly) root.doc.content.push({ type: "paragraph", content: [{ type: "text", text: "本文 </script>" }] });
  return { state: initialCloudState(identity, content), grant: { id: fileId, sha256: asset.sha256 } };
}

it.each([true, false])("excludes private data in preview, HTML, OGP and JSON (private-only body: %s)", async privateOnly => {
  const { preview, publish, serve } = delivery();
  async function render(secret: string) {
    const { state, grant } = mixedContent(secret, privateOnly);
    const draft = preview(state, { ...scope, attachments: privateOnly ? [] : [grant] });
    const { url } = publish(draft, deadline);
    const [html, ogp, json] = await readAll(serve, url);
    for (const output of [JSON.stringify(draft), url, html, ogp, json]) {
      for (const forbidden of [secret, "PRIVATE", "folio-", "sync-1", "[SYNC:", fileId, grant.sha256])
        expect(output).not.toContain(forbidden);
    }
    expect(html + ogp + json).not.toContain("</script>");
    const title = '公開 <例> & "引用"';
    const text = "本文 </script>";
    expect(JSON.parse(ogp)).toEqual({ "og:title": title, "og:description": privateOnly ? "" : text });
    expect(html).toContain('property="og:title" content="公開 &lt;例&gt; &amp; &quot;引用&quot;"');
    expect(html).toContain('property="og:description" content="' + (privateOnly ? "" : "本文 &lt;/script&gt;") + '"');
    expect(JSON.parse(json)).toEqual({ title, blocks: privateOnly ? [] : [
      { type: "file", slot: 0 }, { type: "paragraph", text },
    ] });
    return { html, ogp, json };
  }
  expect(await render("SECRET-A")).toEqual(await render("SECRET-B"));
});
