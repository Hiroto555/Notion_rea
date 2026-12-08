import { test as base, expect, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { addR5Record, createR5Database, disposeR5, launchR5, openR5Database, openR7Settings,
  r5Data, r5Saved, r5Settings, r5SettingsSaved } from "./r5-fixture";
import { openInspector } from "./ui-chrome-controls";

const test = base.extend<{ folio: { app: ElectronApplication; window: Page } }>({
  folio: async ({}, use, info) => {
    const data = r5Data();
    let app: ElectronApplication | undefined;
    try {
      const running = await launchR5(data);
      app = running.app;
      const { window } = running;
      const errors: string[] = [];
      window.on("pageerror", error => errors.push(error.message));
      window.on("crash", () => errors.push("renderer crash"));
      window.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      window.on("websocket", socket => errors.push(socket.url()));
      await window.reload();
      await expect(window.locator(".page-title")).toHaveValue("R5 Home");
      await use(running);
      await info.attach("renderer-diagnostics", { body: JSON.stringify(errors), contentType: "application/json" });
      expect(errors).toEqual([]);
    } finally {
      await disposeR5(data, app);
    }
  },
});

test.use({ actionTimeout: 7000 });

test("S9 PDF export writes a PDF from the page menu", async ({ folio: { app, window } }, info) => {
  const file = info.outputPath("wave12-export.pdf");
  const editor = window.locator(".folio-editor");
  await editor.fill("S9 direct PDF 本文テスト");
  await r5Saved(window);
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async (ownerOrOptions, options?: Electron.SaveDialogOptions) => {
      const settings = options ?? (ownerOrOptions as Electron.SaveDialogOptions);
      if (!settings.defaultPath?.endsWith("R5 Home.pdf")) throw Error("Unexpected PDF filename");
      return { canceled: false, filePath: path };
    };
  }, file);
  await window.getByLabel("ページメニュー", { exact: true }).click();
  await window.getByRole("button", { name: "PDFを書き出す", exact: true }).click();
  await expect.poll(() => existsSync(file)).toBe(true);
  const pdf = readFileSync(file).toString("latin1");
  expect(pdf.startsWith("%PDF-")).toBe(true);
  expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
  await info.attach(basename(file), { path: file, contentType: "application/pdf" });
});

test("S9 timeline places dated records along the axis and opens the selected bar", async ({ folio: { window } }) => {
  const owner = await createR5Database(window, "Calendar");
  for (const title of ["Early", "Late", "Undated"]) await addR5Record(window, owner.id, title);
  await openR7Settings(window, "view-options");
  await r5Settings(window).getByRole("button", { name: "プロパティを編集" }).click();
  const dialog = window.getByRole("dialog", { name: "列の設定" });
  await dialog.getByRole("button", { name: "列を追加" }).click();
  await dialog.getByLabel("列名", { exact: true }).fill("期日");
  await dialog.getByLabel("列の型", { exact: true }).selectOption("date");
  await dialog.getByRole("button", { name: "変更をプレビュー" }).click();
  await dialog.getByRole("button", { name: "この変更を適用" }).click();
  await expect(dialog).toBeHidden();
  await r5SettingsSaved(window);
  const now = new Date();
  const dates = [0, 5].map(offset => new Date(now.getTime() + offset * 86400000).toISOString().slice(0, 10));
  await window.getByLabel("期日 Early", { exact: true }).fill(dates[0]);
  await window.getByLabel("期日 Late", { exact: true }).fill(dates[1]);
  await r5Saved(window);
  await window.getByRole("button", { name: "タイムライン", exact: true }).click();
  const timeline = window.getByRole("region", { name: "タイムラインビュー" });
  const bars = timeline.locator(".r3-timeline-bar");
  await expect(bars).toHaveCount(2);
  for (const [index, date] of dates.entries()) {
    const slot = timeline.locator('.r3-timeline-day[title="' + date + '"]');
    const x = await slot.evaluate(el => el.getBoundingClientRect().left);
    const barX = await bars.nth(index).evaluate(el => el.getBoundingClientRect().left);
    expect(Math.abs(x - barX)).toBeLessThan(3);
  }
  await expect(timeline.locator(".r3-timeline-undated")).toContainText("Undated");
  await bars.nth(1).click();
  await expect(window.getByLabel("レコードのタイトル", { exact: true })).toHaveValue("Late");
  await window.getByRole("button", { name: "レコードを閉じる" }).click();
  const distant = new Date(now.getTime() + 130 * 86400000).toISOString().slice(0, 10);
  await window.getByLabel("期日 Undated", { exact: true }).fill(distant);
  await r5Saved(window);
  // Moving focus out of the edited row re-applies the view's date ordering.
  await timeline.locator("strong").click();
  const farBar = timeline.getByTitle("Undated (" + distant + ")", { exact: true });
  await expect(farBar).toBeVisible();
  const ticks = await timeline.locator(".r3-timeline-day").evaluateAll(nodes => nodes.map(n => ({
    date: n.getAttribute("title")!, x: n.getBoundingClientRect().left,
  })));
  const left = ticks.filter(t => t.date <= distant).at(-1)!;
  const right = ticks.find(t => t.date > distant);
  expect(right).toBeDefined();
  const farX = await farBar.evaluate(el => el.getBoundingClientRect().left);
  expect(farX).toBeGreaterThanOrEqual(left.x - 1);
  expect(farX).toBeLessThan(right!.x);
});

test("S9 cross-database relation opens targets and rolls up external record values", async ({ folio: { window } }) => {
  const target = await createR5Database(window, "Target DB");
  await addR5Record(window, target.id, "Target row");
  await window.getByLabel("見積 Target row", { exact: true }).fill("37");
  await r5Saved(window);
  const owner = await createR5Database(window, "Source DB");
  await addR5Record(window, owner.id, "Source row");
  await window.getByRole("button", { name: "↗ リレーション", exact: true }).click();
  await window.getByLabel("リレーション列名").fill("参照");
  await window.getByRole("button", { name: "↗ リレーション追加" }).click();
  const candidates = window.getByLabel("参照 に関連レコードを追加");
  const fieldFitsText = await candidates.evaluate(select => {
    const style = getComputedStyle(select);
    return select.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) >= parseFloat(style.fontSize);
  });
  expect(fieldFitsText).toBe(true);
  await candidates.selectOption({ label: "R5 Home" });
  await candidates.selectOption({ label: "Target row" });
  for (const [name, method, property] of [["件数", "count", "名前"], ["合計", "sum", "見積"], ["対象DBの合計", "sum", "Target DB · 見積"]]) {
    await window.getByLabel("ロールアップ列名").fill(name);
    await window.getByLabel("集計方法").selectOption(method);
    await window.getByLabel("集計対象プロパティ").selectOption({ label: property });
    await window.getByRole("button", { name: "Σ ロールアップ追加" }).click();
  }
  const totals = window.locator(".r3-rollup-cell");
  await expect(totals).toHaveText(["2", "37", "37"]);
  await window.locator(".r3-relation-chip").getByRole("button", { name: "Target row", exact: true }).click();
  await expect(window.getByLabel("レコードのタイトル", { exact: true })).toHaveValue("Target row");
  await window.getByLabel("見積", { exact: true }).fill("51");
  await r5Saved(window);
  await window.getByRole("button", { name: "レコードを閉じる" }).click();
  await openR5Database(window, "Source DB");
  await expect(totals).toHaveText(["2", "51", "51"]);
  await window.locator(".r3-relation-chip").getByRole("button", { name: "R5 Home", exact: true }).click();
  await expect(window.locator(".page-title")).toHaveValue("R5 Home");
  await window.reload();
  await openR5Database(window, "Source DB");
  await expect(totals).toHaveText(["2", "51", "51"]);
});

test("S9 smart cells render URL, email and tag chips and survive reload", async ({ folio: { window } }) => {
  const owner = await createR5Database(window, "Smart DB");
  for (const [name, value] of [["URL", "https://example.invalid/docs"], ["Email", "s9@example.invalid"], ["Tags", "設計, 検証, 完了"]]) {
    await addR5Record(window, owner.id, name);
    await window.getByLabel("メモ " + name, { exact: true }).fill(value);
    await r5Saved(window);
  }
  for (const reload of [false, true]) {
    if (reload) { await window.reload(); await openR5Database(window, "Smart DB"); }
    await expect(window.getByRole("link", { name: "↗ リンク" })).toHaveAttribute("href", "https://example.invalid/docs");
    await expect(window.getByRole("link", { name: "✉ メール" })).toHaveAttribute("href", "mailto:s9@example.invalid");
    await expect(window.locator(".r3-smart-tag")).toHaveText(["設計", "検証", "完了"]);
  }
});

test("S9 comments post, reply, resolve, reopen and delete", async ({ folio: { window } }) => {
  const inspector = await openInspector(window);
  const comments = inspector.locator(".comments-panel");
  await comments.getByLabel("コメントを追加").fill("設計を確認");
  await comments.getByRole("button", { name: "投稿" }).click();
  await comments.getByRole("button", { name: "返信" }).click();
  await comments.getByLabel("返信を入力").fill("確認しました");
  await comments.getByRole("button", { name: "送信" }).click();
  await expect(comments.locator(".comment-reply")).toContainText("確認しました");
  await comments.getByRole("button", { name: "解決", exact: true }).click();
  await expect(comments.locator(".comment-card")).toHaveCount(0);
  await window.reload();
  await openInspector(window);
  await comments.getByRole("button", { name: "解決済みも表示" }).click();
  await expect(comments.locator(".comment-card")).toContainText("確認しました");
  await comments.getByRole("button", { name: "再開" }).click();
  await expect(comments.locator(".inspector-label")).toHaveText("コメント (1)");
  await comments.getByRole("button", { name: "削除" }).click();
  await expect(comments.locator(".comment-card")).toHaveCount(0);
});

test("S9 synced block changes reach both pages and survive subsequent typing and reload", async ({ folio: { window } }) => {
  await openInspector(window);
  const panel = window.getByRole("region", { name: "同期ブロック" });
  const editor = window.locator(".folio-editor");
  await panel.getByRole("button", { name: "＋新規" }).click();
  await panel.getByLabel("同期ブロック名").fill("共有文");
  await panel.getByLabel("同期ブロック本文").fill("初版");
  await panel.getByRole("button", { name: "作成" }).click();
  await panel.getByRole("button", { name: "挿入" }).click();
  await expect(editor).toContainText("初版");
  await r5Saved(window);
  await window.getByRole("button", { name: /^新しいページ/ }).click();
  await expect(window.locator(".page-title")).not.toHaveValue("R5 Home");
  await window.locator(".page-title").fill("Second page");
  await panel.getByRole("button", { name: "挿入" }).click();
  await expect(editor).toContainText("初版");
  await r5Saved(window);
  await panel.getByRole("button", { name: "編集・同期" }).click();
  await panel.getByLabel("同期ブロック本文").fill("第二版の本文");
  await panel.getByRole("button", { name: "更新して全ページ同期" }).click();
  await expect(editor).toContainText("第二版の本文");
  await editor.press("ControlOrMeta+End");
  await window.keyboard.press("Enter");
  await window.keyboard.insertText("同期直後の追記");
  await r5Saved(window);
  await window.getByTitle("R5 Home", { exact: true }).click();
  await expect(editor).toContainText("第二版の本文");
  await window.reload();
  await expect(editor).toContainText("第二版の本文");
  await expect(editor).not.toContainText("初版");
  await window.getByTitle("Second page", { exact: true }).click();
  await expect(editor).toContainText("第二版の本文");
  await expect(editor).toContainText("同期直後の追記");
});

test("S9 two- and three-column slash layouts save edits to every column", async ({ folio: { window } }) => {
  const editor = window.locator(".folio-editor");
  for (const count of [2, 3]) {
    if (count === 3) {
      await window.getByRole("button", { name: /^新しいページ/ }).click();
      await expect(window.locator(".page-title")).not.toHaveValue("R5 Home");
    }
    await editor.fill("");
    await editor.pressSequentially("/" + count + "col");
    await expect(window.getByRole("listbox")).toBeVisible();
    await window.keyboard.press("Enter");
    const cells = editor.locator("tr:first-child td");
    await expect(cells).toHaveCount(count);
    const labels = Array.from({ length: count }, (_, i) => "検証列 " + (i + 1));
    for (const [i, label] of labels.entries()) {
      await cells.nth(i).locator("p").click({ clickCount: 3 });
      await window.keyboard.insertText(label);
    }
    await expect(cells).toHaveText(labels);
    await r5Saved(window);
    await window.reload();
    await expect(cells).toHaveText(labels);
  }
});
