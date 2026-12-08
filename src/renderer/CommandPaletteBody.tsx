import { Database as DatabaseIcon, Moon, Plus, Sun } from "lucide-react";
import type { Page } from "../shared/types";
import type { PaletteCommand } from "./command-palette";
import type { SearchKindFilter, SearchSortMode } from "./search-filter";

export interface CommandPaletteRecentAndFiltersProps {
  query: string;
  recentPages: readonly Page[];
  searchKind: SearchKindFilter;
  searchSort: SearchSortMode;
  onSelectPage: (id: string) => void;
  onChangeKind: (kind: SearchKindFilter) => void;
  onToggleSort: () => void;
}

export function CommandPaletteHeaderExtras({
  query,
  recentPages,
  searchKind,
  searchSort,
  onSelectPage,
  onChangeKind,
  onToggleSort,
}: CommandPaletteRecentAndFiltersProps) {
  return (
    <>
      {!query && recentPages.length > 0 && (
        <div className="palette-recent" role="group" aria-label="最近開いたページ">
          <div className="menu-caption">最近開いたページ</div>
          <div className="palette-recent-chips">
            {recentPages.slice(0, 5).map((rp) => (
              <button
                key={rp.id}
                type="button"
                className="palette-recent-chip"
                onClick={() => onSelectPage(rp.id)}
              >
                <span>{rp.icon || "📄"}</span>
                <span>{rp.title || "無題"}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="palette-filter-bar" role="group" aria-label="検索フィルタ">
        {(
          [
            ["all", "すべて"],
            ["page", "ページ"],
            ["database", "DB"],
            ["favorite", "★ お気に入り"],
          ] as const
        ).map(([kind, label]) => (
          <button
            key={kind}
            type="button"
            aria-pressed={searchKind === kind}
            className={"palette-filter-chip" + (searchKind === kind ? " active" : "")}
            onClick={() => onChangeKind(kind)}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          className="palette-filter-chip palette-sort-chip"
          onClick={onToggleSort}
        >
          並び順: {searchSort === "updated" ? "更新日順" : "関連度"}
        </button>
      </div>
    </>
  );
}

export interface CommandPaletteCommandsAndFooterProps {
  commands: readonly PaletteCommand[];
  resultsOffset: number;
  searchIndex: number;
  theme: string;
  onHoverIndex: (index: number) => void;
  onRunCommand: (commandId: string) => void;
  onCreatePage: () => void;
  onCreateDatabase: () => void;
  onToggleTheme: () => void;
}

export function CommandPaletteFooterExtras({
  commands,
  resultsOffset,
  searchIndex,
  theme,
  onHoverIndex,
  onRunCommand,
  onCreatePage,
  onCreateDatabase,
  onToggleTheme,
}: CommandPaletteCommandsAndFooterProps) {
  return (
    <>
      {commands.length > 0 && (
        <div className="palette-commands" role="listbox" aria-label="コマンド候補">
          <div className="menu-caption">コマンド</div>
          {commands.map((cmd, idx) => {
            const itemIndex = resultsOffset + idx;
            return (
              <button
                key={cmd.id}
                type="button"
                role="option"
                aria-selected={searchIndex === itemIndex}
                className={
                  "palette-command-item" + (searchIndex === itemIndex ? " selected" : "")
                }
                onMouseEnter={() => onHoverIndex(itemIndex)}
                onClick={() => onRunCommand(cmd.id)}
              >
                <span className="palette-command-main">
                  <strong>{cmd.label}</strong>
                  <small>{cmd.description}</small>
                </span>
                {cmd.shortcut && <kbd>{cmd.shortcut}</kbd>}
              </button>
            );
          })}
        </div>
      )}
      <div className="palette-actions">
        <button title="新しいページ (⌘N)" onClick={onCreatePage}>
          <Plus size={14} />
          ページを作成
        </button>
        <button title="新しいデータベース" onClick={onCreateDatabase}>
          <DatabaseIcon size={14} />
          データベース
        </button>
        <button title="テーマを切り替え (⌘⇧L)" onClick={onToggleTheme}>
          {theme === "light" ? <Moon size={14} /> : <Sun size={14} />}
          テーマ
        </button>
      </div>
    </>
  );
}
