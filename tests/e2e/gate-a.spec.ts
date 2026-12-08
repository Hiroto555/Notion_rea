import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import {
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { observeDrag, dragEvidence } from "./drag-observer";
import { elapseVersionInterval } from "./version-history-clock";
import { beginRealDrag } from "./real-drag";
import { fixtureElectronOptions, fixtureRoot } from "./fixture-isolation";
import { killFixture, launchFixture } from "./recovery-ci-runtime";
import {
  clickEditorEditButton,
  clickPageLink,
  documentEditor,
  openInspector,
} from "./ui-chrome-controls";
let traceEnabled = false,
  dragObserved = false;
const dragSession = () => ({ app, window, folder, restart: async () => {} });
const primary = (key: string) =>
  process.platform === "darwin"
    ? `Meta+${key}`
    : key === "ArrowLeft"
      ? "Home"
      : `Control+${key}`;
let app: ElectronApplication, window: Page, folder: string, root: string, exportsDir: string, inputsDir: string;
async function launch(waitForTitle = true) {
  app = await launchFixture(folder);
  window = await app.firstWindow();
  if (waitForTitle) await window.waitForSelector(".page-title");
  // recovery-ci-runtime owns tracing on validated Linux CI; keep the
  // macOS-only diagnostic tracing that these acceptance cases already used.
  if (traceEnabled && process.env.FOLIO_LINUX_GUI_CI !== "1")
    await app
      .context()
      .tracing.start({ screenshots: true, snapshots: true, sources: true });
}
async function stop() {
  if (process.env.FOLIO_LINUX_GUI_CI === "1") await killFixture(app);
  else await app.close();
}
test.beforeEach(async ({}, info) => {
  traceEnabled =
    info.title.startsWith("F11 editing") ||
    info.title.startsWith("F02 full-text");
  dragObserved = false;
  root = fixtureRoot("gate-a-e2e-");
  folder = join(root, "workspace");
  exportsDir = join(root, "exports");
  inputsDir = join(root, "inputs");
  mkdirSync(folder);
  mkdirSync(exportsDir);
  mkdirSync(inputsDir);
  await launch();
});
test.afterEach(async ({}, info) => {
  if (app) {
    if (traceEnabled) {
      try {
        if (dragObserved) {
          await dragEvidence(dragSession(), info);
          writeFileSync(
            info.outputPath("move-requests.json"),
            JSON.stringify(
              await app.evaluate(() => ({
                requests: (globalThis as any).moveRequests,
                heldLoad: (globalThis as any).heldLoad,
              })),
              null,
              2,
            ),
          );
        }
        await window.screenshot({ path: info.outputPath("screen.png") });
        await app
          .context()
          .tracing.stop({ path: info.outputPath("trace.zip") });
      } catch {}
    }
    try { await app.evaluate(() => (globalThis as any).releaseLoad?.()); } catch {}
    if (process.env.FOLIO_LINUX_GUI_CI !== "1") try {
      await app.evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) w.destroy();
      });
    } catch {}
    await stop();
  }
  rmSync(root, { recursive: true, force: true });
});
async function saveDialog(path: string) {
  await app.evaluate(({ dialog }, p) => {
    dialog.showSaveDialog = (async () => ({
      canceled: false,
      filePath: p,
    })) as typeof dialog.showSaveDialog;
  }, path);
}
async function openDialog(path: string) {
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [p],
    })) as typeof dialog.showOpenDialog;
  }, path);
}
async function saved() {
  await expect(window.locator(".save-state")).toHaveText("保存済み");
}
test("F01 same-page sidebar/search reselection keeps editor, attachment, link and exports", async () => {
  await window.keyboard.press(primary("n"));
  await window
    .getByLabel("ページタイトル", { exact: true })
    .fill("Gate A original");
  await window.locator(".folio-editor").fill("Original body");
  await saved();
  await window
    .locator(".folio-editor")
    .evaluate((el) => ((globalThis as any).originalEditorDOM = el));
  for (let i = 0; i < 5; i++)
    await window
      .locator(".page-tree-label")
      .filter({ hasText: "Gate A original" })
      .click();
  await window.keyboard.press(primary("p"));
  await window.getByLabel("検索キーワード").fill("Gate A original");
  await window.locator(".search-results button").first().click();
  const md = join(exportsDir, "export.md");
  await saveDialog(md);
  await window.getByLabel("ページメニュー", { exact: true }).click();
  await window
    .getByRole("button", { name: "Markdownを書き出す", exact: true })
    .click();
  await expect.poll(() => existsSync(md)).toBe(true);
  expect(readFileSync(md, "utf8")).toContain("Original body");
  expect(
    await window
      .locator(".folio-editor")
      .evaluate((el) => el === (globalThis as any).originalEditorDOM),
  ).toBe(true);
  await clickEditorEditButton(documentEditor(window), "元に戻す");
  await expect(window.locator(".folio-editor")).not.toContainText(
    "Original body",
  );
  await clickEditorEditButton(documentEditor(window), "やり直す");
  await expect(window.locator(".folio-editor")).toContainText("Original body");
  const file = join(inputsDir, "note.txt");
  writeFileSync(file, "attachment");
  await openDialog(file);
  await window.getByRole("button", { name: "添付", exact: true }).click();
  await expect(window.locator(".folio-editor")).toContainText("note.txt");
  await window.locator(".folio-editor").press("End");
  await window.locator(".folio-editor").press("Enter");
  await clickPageLink(documentEditor(window));
  await window.getByLabel("検索キーワード").fill("アイデアノート");
  await window.locator(".search-results button").filter({ hasText: "アイデアノート" }).click();
  await expect(window.locator(".folio-editor")).toContainText("アイデアノート");
  const html = join(exportsDir, "export.html");
  await saveDialog(html);
  await window.getByLabel("ページメニュー", { exact: true }).click();
  await window
    .getByRole("button", { name: "HTMLを書き出す", exact: true })
    .click();
  await expect.poll(() => existsSync(html)).toBe(true);
  expect(readFileSync(html, "utf8")).toContain("Original body");
  await saved();
});
for (const name of [
  "LICENSE",
  "資料.日本語",
  "file.abcdefghijklmnop",
  "archive.tar.gz",
  "IMAGE.PNG",
])
  test("F05 attachment roundtrip " + name, async () => {
    const source = join(inputsDir, name),
      dest = join(exportsDir, "download");
    const bytes = Buffer.from([0, 255, 1, 128, 10]);
    writeFileSync(source, bytes);
    await openDialog(source);
    const file = await window.evaluate(() =>
      globalThis.window.folio.request<{ url: string }>({ type: "attach" }),
    );
    await saveDialog(dest);
    await window.evaluate(
      (url) =>
        globalThis.window.folio.request({ type: "downloadAttachment", url }),
      file.url,
    );
    expect(readFileSync(dest)).toEqual(bytes);
  });
test("F06 synthetic composing Enter does not navigate search or link (not physical IME)", async () => {
  for (const mode of ["search", "link"]) {
    if (mode === "search") await window.keyboard.press(primary("p"));
    else await clickPageLink(documentEditor(window));
    await window.getByLabel("検索キーワード").fill("アイデアノート");
    await expect(window.locator(".search-results button")).toHaveCount(1);
    await window.getByLabel("検索キーワード").evaluate((el) => {
      el.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(window.getByRole("dialog")).toBeVisible();
    await window
      .getByLabel("検索キーワード")
      .evaluate((el) =>
        el.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true }),
        ),
      );
    await window.keyboard.press("Escape");
  }
});
test("F11 editing during move and delayed load keeps local patch and durable revision", async ({}, info) => {
  await window.keyboard.press(primary("n"));
  await window
    .getByLabel("ページタイトル", { exact: true })
    .fill("Before move");
  await window.locator(".folio-editor").click();
  await window.keyboard.press(primary("b"));
  await window.keyboard.insertText("Formatted move body");
  await window.keyboard.press(primary("b"));
  await saved();
  const initial = await window.evaluate(async () => {
    const state = await globalThis.window.folio.request<any>({ type: "load" });
    const source = state.pages.find((p: any) => p.title === "Before move");
    const target = state.pages.find((p: any) => p.title === "アイデアノート");
    const child = await globalThis.window.folio.request<any>({ type: "create", parentId: source.id, kind: "page", title: "Move child" });
    return { sourceId: source.id, targetId: target.id, childId: child.id, doc: source.doc };
  });
  await observeDrag(dragSession());
  dragObserved = true;
  await app.evaluate(({ ipcMain }) => {
    const ipc = ipcMain as any;
    const original = ipc._invokeHandlers.get("folio:request:diagnostic-v1");
    let armed = false;
    (globalThis as any).moveRequests = [];
    ipc.removeHandler("folio:request:diagnostic-v1");
    ipc.handle("folio:request:diagnostic-v1", async (event: any, req: any) => {
      (globalThis as any).moveRequests.push({
        type: req.type,
        id: req.id ?? req.operation?.pageId,
        parentId: req.parentId,
        stage: "start",
      });
      const result = await original(event, req);
      (globalThis as any).moveRequests.push({ type: req.type, stage: "ack" });
      if (req.type === "move") armed = true;
      else if (req.type === "load" && armed) {
        armed = false;
        (globalThis as any).heldLoad = true;
        await new Promise<void>((r) => ((globalThis as any).releaseLoad = r));
      }
      return result;
    });
  });
  const source = window.locator(".page-tree-row").filter({
    has: window.locator(".page-tree-label", { hasText: "Before move" }),
  });
  const target = window.locator(".page-tree-row").filter({
    has: window.locator(".page-tree-label", { hasText: "アイデアノート" }),
  });
  const attempt = await beginRealDrag(window, source);
  try {
    await target.hover();
    await target.hover();
    await window.mouse.up();
  } finally { await attempt.cleanup(); }
  // Tree drop intentionally stops bubbling; verify the native capture journal.
  await expect
    .poll(() =>
      window.evaluate(() =>
        (globalThis as any).dragJournal.some((e: any) => e.type === "drop"),
      ),
    )
    .toBe(true);
  await expect
    .poll(() => app.evaluate(() => (globalThis as any).heldLoad))
    .toBe(true);
  await window
    .getByLabel("ページタイトル", { exact: true })
    .fill("Local edit during move");
  await app.evaluate(() => (globalThis as any).releaseLoad());
  await expect(
    window.getByLabel("ページタイトル", { exact: true }),
  ).toHaveValue("Local edit during move");
  await saved();
  const p = await window.evaluate(async () => {
    const s = await globalThis.window.folio.request<any>({ type: "load" });
    return s.pages.find((p: any) => p.title === "Local edit during move");
  });
  expect(p?.id).toBe(initial.sourceId);
  expect(p?.parentId).toBe(initial.targetId);
  expect(p?.doc).toEqual(initial.doc);
  const hierarchy = await window.evaluate(async (ids) => {
    const pages = (await globalThis.window.folio.request<any>({ type: "load" })).pages;
    return { child: pages.find((x: any) => x.id === ids.childId), siblings: pages.filter((x: any) => x.parentId === ids.targetId).sort((a: any, b: any) => a.position - b.position).map((x: any) => x.id) };
  }, initial);
  expect(hierarchy.child.parentId).toBe(initial.sourceId);
  expect(hierarchy.siblings).toContain(initial.sourceId);
  await dragEvidence(dragSession(), info);
  writeFileSync(
    info.outputPath("move-requests.json"),
    JSON.stringify(
      await app.evaluate(() => ({
        requests: (globalThis as any).moveRequests,
        heldLoad: (globalThis as any).heldLoad,
      })),
      null,
      2,
    ),
  );
  dragObserved = false;
  await app
    .context()
    .tracing.stop({ path: info.outputPath("before-restart.zip") });
  await stop();
  await launch();
  await expect(
    window.getByLabel("ページタイトル", { exact: true }),
  ).toHaveValue("Local edit during move");
  const reopened = await window.evaluate(async (ids) => {
    const pages = (await globalThis.window.folio.request<any>({ type: "load" })).pages;
    return { source: pages.find((x: any) => x.id === ids.sourceId), child: pages.find((x: any) => x.id === ids.childId), siblings: pages.filter((x: any) => x.parentId === ids.targetId).sort((a: any, b: any) => a.position - b.position).map((x: any) => x.id) };
  }, initial);
  expect(reopened.source.parentId).toBe(initial.targetId);
  expect(reopened.source.doc).toEqual(initial.doc);
  expect(reopened.child.parentId).toBe(initial.sourceId);
  expect(reopened.siblings).toEqual(hierarchy.siblings);
});

test("F02 full-text search, preview, count and in-page selection cross inline marks", async () => {
  const id = await window.evaluate(async () => {
    const p = await globalThis.window.folio.request<any>({
      type: "create",
      parentId: null,
      kind: "page",
      title: "Formatted words",
    });
    await globalThis.window.folio.request({
      type: "update",
      id: p.id,
      revision: 0,
      patch: {
        doc: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "不" },
                { type: "text", text: "動", marks: [{ type: "bold" }] },
                { type: "text", text: "産" },
                { type: "hardBreak" },
                { type: "text", text: "soft" },
                {
                  type: "text",
                  text: "ware",
                  marks: [
                    { type: "link", attrs: { href: "https://example.com" } },
                  ],
                },
              ],
            },
          ],
        },
      },
    });
    await globalThis.window.folio.request({
      type: "setting",
      key: "activePage",
      value: p.id,
    });
    return p.id;
  });
  await window.reload();
  await expect(window.locator(".folio-editor strong")).toHaveText("動");
  await openInspector(window);
  await expect(
    window
      .locator(".inspector dt")
      .filter({ hasText: "文字数" })
      .locator("+ dd"),
  ).toHaveText("12");
  for (const word of ["不動産", "software"]) {
    await window.keyboard.press(primary("p"));
    await window.getByLabel("検索キーワード").fill(word);
    await expect(window.locator(".search-results button")).toHaveCount(1);
    await expect(window.locator(".search-results small")).toContainText(word);
    await window.keyboard.press("Enter");
    await window.keyboard.press(primary("f"));
    await window.getByLabel("ページ内検索", { exact: true }).fill(word);
    await expect(window.locator(".page-find")).toContainText("1 件");
    await window.getByRole("button", { name: "表示", exact: true }).click();
    // Tiptap focuses on the next animation frame. Check the completed user
    // selection, not the transient state before that focus callback.
    await expect(window.locator(".folio-editor")).toBeFocused();
    await expect
      .poll(() => window.evaluate(() => globalThis.getSelection()?.toString()))
      .toBe(word);
  }
  const loaded = await window.evaluate(
    (id) =>
      globalThis.window.folio
        .request<any>({ type: "load" })
        .then((s) => s.pages.find((p: any) => p.id === id)),
    id,
  );
  expect(loaded.doc.content[0].content[1].marks[0].type).toBe("bold");
});
test("F04 DB delete Undo, restart history restore and property history retain IDs and values", async () => {
  await window
    .getByRole("button", { name: "◈ プロジェクト", exact: true })
    .click();
  const original = await window.evaluate(async () => {
    const s = await globalThis.window.folio.request<any>({ type: "load" });
    return s.pages.find((p: any) => p.title === "プロジェクト");
  });
  elapseVersionInterval(folder, original.id);
  await window
    .getByLabel("削除 ワークスペースを整える", { exact: true })
    .click();
  await expect(window.locator("tbody tr")).toHaveCount(2);
  await window
    .getByRole("button", { name: "DB変更を元に戻す", exact: true })
    .click();
  await expect(window.locator("tbody tr")).toHaveCount(3);
  await saved();
  elapseVersionInterval(folder, original.id);
  await window
    .getByLabel("削除 ワークスペースを整える", { exact: true })
    .click();
  await saved();
  await stop();
  await launch();
  await expect(window.locator("tbody tr")).toHaveCount(2);
  await openInspector(window);
  await window
    .getByRole("button", { name: "変更履歴を見る", exact: true })
    .click();
  await window
    .getByRole("dialog")
    .locator(".dialog-list > div")
    .filter({ hasText: "3 行:" })
    .first()
    .getByRole("button", { name: "復元", exact: true })
    .click();
  await expect(window.locator("tbody tr")).toHaveCount(3);
  await saved();
  await expect(
    window.getByRole("button", { name: "DB変更を元に戻す", exact: true }),
  ).toBeDisabled();
  const restored = await window.evaluate(
    (id) =>
      globalThis.window.folio
        .request<any>({ type: "load" })
        .then((s) => s.pages.find((p: any) => p.id === id)),
    original.id,
  );
  expect(restored.database).toEqual(original.database);
  elapseVersionInterval(folder, original.id);
  await window
    .locator('[data-settings-menu-trigger="view-options"]')
    .click();
  await window
    .getByRole("button", { name: "＋ プロパティ", exact: true })
    .click();
  await window.getByLabel("プロパティ名", { exact: true }).fill("追加列");
  await window.getByRole("button", { name: "追加", exact: true }).click();
  await expect(window.locator("thead")).toContainText("追加列");
  await saved();
  await openInspector(window);
  await window
    .getByRole("button", { name: "変更履歴を見る", exact: true })
    .click();
  await window
    .getByRole("dialog")
    .locator(".dialog-list > div")
    .first()
    .getByRole("button", { name: "復元", exact: true })
    .click();
  await expect(window.locator("thead")).not.toContainText("追加列");
  await saved();
  await stop();
  await launch();
  await expect(window.locator("thead")).not.toContainText("追加列");
});
test("F06 editor selection Cmd+K sets page link without replacing text; modal and prevented keys win", async () => {
  await window.keyboard.press(primary("n"));
  await window.locator(".folio-editor").fill("Keep selected text");
  await window.locator(".folio-editor").click();
  await window.keyboard.press(primary("a"));
  await window.keyboard.press(primary("k"));
  await expect(
    window.getByRole("dialog", { name: "ページリンク", exact: true }),
  ).toBeVisible();
  await window.getByLabel("検索キーワード").fill("アイデアノート");
  await window.locator(".search-results button").first().click();
  await expect(window.locator(".folio-editor a")).toHaveText(
    "Keep selected text",
  );
  await saved();
  await window.evaluate((isMac) => {
    document.addEventListener("keydown", (e) => e.preventDefault(), {
      once: true,
    });
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, process.platform === "darwin");
  await expect(window.getByRole("dialog")).toHaveCount(0);
  await window.keyboard.press(primary("p"));
  const before = await window.locator(".page-tree-label").count();
  await window.keyboard.press(primary("n"));
  await expect(
    window.getByRole("dialog", { name: "ワークスペース検索", exact: true }),
  ).toBeVisible();
  await expect(window.locator(".page-tree-label")).toHaveCount(before);
  await window.keyboard.press("Escape");
});
test("F07 invalid IPC is rejected and unknown stored schema is read-only with exact source export", async () => {
  const p = await window.evaluate(async () => {
    const s = await globalThis.window.folio.request<any>({ type: "load" });
    return s.pages.find((p: any) => p.title === "ようこそ、Folioへ");
  });
  const error = await window.evaluate(async (p) => {
    try {
      await globalThis.window.folio.request({
        type: "update",
        id: p.id,
        revision: p.revision,
        patch: {
          doc: { type: "doc", content: [{ type: "text", text: "bad" }] },
        },
      });
      return "accepted";
    } catch (e) {
      return String(e);
    }
  }, p);
  expect(error).toContain("Invalid");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(folder, "workspace.sqlite"));
  const raw = JSON.stringify({ ...p, doc: { ...p.doc, schemaVersion: 999 } });
  db.prepare("UPDATE pages SET data=? WHERE id=?").run(raw, p.id);
  db.close();
  await window.reload();
  await expect(window.getByRole("alert")).toContainText("原本を保全");
  await expect(window.locator(".folio-editor")).toHaveCount(0);
  const exportFile = join(exportsDir, "raw.json");
  await saveDialog(exportFile);
  await window
    .getByRole("button", { name: "原本JSONを保存", exact: true })
    .click();
  await expect.poll(() => existsSync(exportFile)).toBe(true);
  expect(readFileSync(exportFile, "utf8")).toBe(raw);
  const after = await window.evaluate(
    (id) => globalThis.window.folio.request<string>({ type: "pageSource", id }),
    p.id,
  );
  expect(after).toBe(raw);
  await window.screenshot({ path: "output/gate-a/unsupported-document.png" });
});
test("F11 failed write exports pending patch and persisted state, then recovers a separate page", async () => {
  const original = await window.evaluate(async () => {
    const s = await globalThis.window.folio.request<any>({ type: "load" });
    const p = s.pages.find((p: any) => p.title === "ようこそ、Folioへ");
    await globalThis.window.folio.request({
      type: "update",
      id: p.id,
      revision: p.revision,
      patch: { title: "Stored competing title" },
    });
    return p;
  });
  await window
    .getByLabel("ページタイトル", { exact: true })
    .fill("Local unsaved title");
  await window.locator(".folio-editor").fill("Local unsaved body");
  await expect(window.getByRole("alert")).toContainText("競合");
  const recovery = join(exportsDir, "recovery.json");
  await saveDialog(recovery);
  await window
    .getByRole("button", { name: "退避して再読込", exact: true })
    .click();
  await expect(
    window.getByLabel("ページタイトル", { exact: true }),
  ).toHaveValue("Stored competing title");
  const exported = JSON.parse(readFileSync(recovery, "utf8"));
  expect(exported.schemaVersion).toBe(2);
  expect(exported.pages).toHaveLength(1);
  expect(exported.pages[0].title).toBe("Local unsaved title");
  expect(JSON.stringify(exported.pages[0].doc)).toContain("Local unsaved body");
  await openDialog(recovery);
  await window.getByLabel("ページメニュー", { exact: true }).click();
  await window
    .getByRole("button", { name: "退避JSONから復旧", exact: true })
    .click();
  await expect(
    window.getByLabel("ページタイトル", { exact: true }),
  ).toHaveValue("Local unsaved title");
  await expect(window.locator(".folio-editor")).toContainText(
    "Local unsaved body",
  );
  await saved();
  const state = await window.evaluate(() =>
    globalThis.window.folio.request<any>({ type: "load" }),
  );
  expect(state.pages.find((p: any) => p.id === original.id).title).toBe(
    "Stored competing title",
  );
  await stop();
  await launch();
  await expect(window.locator(".folio-editor")).toContainText(
    "Local unsaved body",
  );
});

test("F03 default userData path and pre-ready directory failure are observable without touching user data", async () => {
  const { spawn } = await import("node:child_process");
  const { default: executable } = await import("electron");
  const blocker = join(inputsDir, "not-a-directory"),
    report = join(inputsDir, "startup-error.json"),
    bootstrap = join(inputsDir, "startup.cjs");
  writeFileSync(blocker, "keep");
  writeFileSync(
    bootstrap,
    `const {dialog}=require('electron'); dialog.showErrorBox=(title,message)=>require('node:fs').writeFileSync(${JSON.stringify(report)},JSON.stringify({title,message})); require(${JSON.stringify(resolve("dist/main.cjs"))});`,
  );
  const exit = await new Promise<number | null>((resolveExit, reject) => {
    const launch = fixtureElectronOptions(folder);
    const child = spawn(executable as unknown as string, [...launch.args.slice(0, -1), bootstrap], {
      env: { ...launch.env, FOLIO_DATA_DIR: join(blocker, "workspace") },
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("startup failure did not exit"));
    }, 15000);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
  expect(exit).toBe(0);
  expect(JSON.parse(readFileSync(report, "utf8")).message).toContain(
    "保存先を作成できません",
  );
  expect(readFileSync(blocker, "utf8")).toBe("keep");
  const appData = join(inputsDir, "isolated-app-data"),
    defaultBootstrap = join(inputsDir, "default.cjs");
  writeFileSync(
    defaultBootstrap,
    `const {app}=require('electron'); require('node:fs').mkdirSync(${JSON.stringify(appData)},{recursive:true});app.setPath('appData',${JSON.stringify(appData)});require(${JSON.stringify(resolve("dist/main.cjs"))});`,
  );
  const options = fixtureElectronOptions(folder);
  delete (options.env as Record<string, string | undefined>).FOLIO_DATA_DIR;
  const other = await electron.launch({...options, args: [...options.args.slice(0, -1), defaultBootstrap]});
  try {
    const view = await other.firstWindow();
    await view.waitForSelector(".page-title");
    expect(await other.evaluate(({ app }) => app.getPath("userData"))).toBe(
      join(appData, "Folio"),
    );
    expect(
      existsSync(join(appData, "Folio", "workspace", "workspace.sqlite")),
    ).toBe(true);
  } finally {
    await killFixture(other);
  }
});
test("F07 malformed JSON stays read-only with raw export while healthy pages remain accessible", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const original = await window.evaluate(async () => {
    const s = await globalThis.window.folio.request<any>({ type: "load" });
    return s.pages.find((p: any) => p.title === "ようこそ、Folioへ");
  });
  let db = new DatabaseSync(join(folder, "workspace.sqlite"));
  const nullDoc = JSON.stringify({ ...original, doc: null });
  db.prepare("UPDATE pages SET data=? WHERE id=?").run(nullDoc, original.id);
  db.close();
  await window.reload();
  await expect(window.getByRole("alert")).toContainText("原本を保全");
  await expect(window.locator(".folio-editor")).toHaveCount(0);
  db = new DatabaseSync(join(folder, "workspace.sqlite"));
  db.prepare("UPDATE pages SET data=? WHERE id=?").run(
    "{broken-json",
    original.id,
  );
  db.close();
  await stop();
  app = await launchFixture(folder);
  window = await app.firstWindow();
  await expect(window.getByRole("alert")).toContainText("壊れたJSON");
  await expect(window.locator(".folio-editor")).toHaveCount(0);
  const exportFile = join(exportsDir, "damaged-original.json");
  await saveDialog(exportFile);
  await window
    .getByRole("button", { name: "原本JSONを保存", exact: true })
    .click();
  await expect.poll(() => existsSync(exportFile)).toBe(true);
  expect(readFileSync(exportFile, "utf8")).toBe("{broken-json");
  const healthy = await window.evaluate(async (brokenId) => {
    const snapshot = await globalThis.window.folio.request<any>({ type: "load" });
    const page = snapshot.pages.find((item: any) => item.id !== brokenId && item.kind === "page" && !item.deletedAt && !item.documentError);
    await globalThis.window.folio.request({ type: "setting", key: "activePage", value: page.id });
    return page.title as string;
  }, original.id);
  await window.reload();
  await expect(window.locator(".page-title")).toHaveValue(healthy);
  await expect(window.locator(".folio-editor")).toBeVisible();
  db = new DatabaseSync(join(folder, "workspace.sqlite"), { readOnly: true });
  expect(
    db.prepare("SELECT data FROM pages WHERE id=?").get(original.id)?.data,
  ).toBe("{broken-json");
  db.close();
});
