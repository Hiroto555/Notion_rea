import { describe, expect, it } from "vitest";
import {
  clampPaletteIndex,
  filterPaletteCommands,
  type PaletteCommand,
} from "../src/renderer/command-palette";

const sampleCommands: PaletteCommand[] = [
  {
    id: "new-page",
    label: "新しいページを作成",
    description: "空白ページを追加します",
    shortcut: "⌘N",
    keywords: ["new", "page", "create", "新規", "ページ"],
  },
  {
    id: "new-database",
    label: "新しいデータベースを作成",
    description: "表・ボード・カレンダーで管理できるDBを作成します",
    keywords: ["new", "database", "db", "テーブル", "データベース"],
  },
  {
    id: "toggle-theme",
    label: "テーマを切り替え",
    description: "ライト / ダーク表示を切り替えます",
    shortcut: "⌘⇧L",
    keywords: ["theme", "dark", "light", "ダーク", "ライト", "テーマ"],
  },
  {
    id: "disabled-action",
    label: "無効なコマンド",
    description: "選択できません",
    keywords: ["disabled", "theme"],
    disabled: true,
  },
];

describe("command-palette", () => {
  it("returns empty when query is blank", () => {
    expect(filterPaletteCommands(sampleCommands, "")).toEqual([]);
    expect(filterPaletteCommands(sampleCommands, "   ")).toEqual([]);
  });

  it("matches Japanese and English keywords and excludes disabled commands", () => {
    const byJapanese = filterPaletteCommands(sampleCommands, "ダーク");
    expect(byJapanese.map((c) => c.id)).toEqual(["toggle-theme"]);

    const byEnglish = filterPaletteCommands(sampleCommands, "theme");
    expect(byEnglish.map((c) => c.id)).toEqual(["toggle-theme"]);
  });

  it("requires all space-separated tokens to match and prioritizes stronger label hits", () => {
    const matches = filterPaletteCommands(sampleCommands, "new db");
    expect(matches.map((c) => c.id)).toEqual(["new-database"]);

    const allNew = filterPaletteCommands(sampleCommands, "新しい");
    expect(allNew.length).toBe(2);
  });

  it("clamps palette index safely", () => {
    expect(clampPaletteIndex(-1, 5)).toBe(0);
    expect(clampPaletteIndex(10, 5)).toBe(4);
    expect(clampPaletteIndex(2, 0)).toBe(0);
  });
});
