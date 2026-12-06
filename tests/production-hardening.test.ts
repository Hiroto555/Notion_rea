import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

describe("production hardening invariants", () => {
  it("blocks webview attachment and enforces http/https protocol in main openExternal", () => {
    const mainSource = readFileSync(resolve(root, "src/main/index.ts"), "utf8");
    expect(mainSource).toContain('will-attach-webview');
    expect(mainSource).toContain('parsed.protocol !== "https:" && parsed.protocol !== "http:"');
  });

  it("strips dev websocket origin from production CSP in vite config", () => {
    const viteConfig = readFileSync(resolve(root, "vite.config.ts"), "utf8");
    expect(viteConfig).toContain("folio-production-csp");
    expect(viteConfig).toContain("connect-src 'self';");
  });

  it("keeps sprint roadmap links relative without personal home paths", () => {
    const sprintDoc = readFileSync(
      resolve(root, "docs/roadmap/20261108-lv456-sprint.ja.md"),
      "utf8",
    );
    expect(sprintDoc).not.toMatch(/\/Users\/[^/\s]+\//);
  });

  it("wires /today slash command and code block copy toolbar in Editor", () => {
    const editorSource = readFileSync(resolve(root, "src/editor/Editor.tsx"), "utf8");
    expect(editorSource).toContain('key: "today date 今日 日付"');
    expect(editorSource).toContain("code-block-copy");
  });
});
