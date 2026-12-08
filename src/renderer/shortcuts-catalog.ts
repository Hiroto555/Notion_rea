export interface ShortcutItem {
  keys: string[];
  label: string;
}

export interface ShortcutGroup {
  id: string;
  title: string;
  items: ShortcutItem[];
}

export const KEYBOARD_SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    id: "workspace",
    title: "ワークスペース・移動",
    items: [
      { keys: ["⌘", "K"], label: "コマンドパレット・全文検索を開く" },
      { keys: ["⌘", "P"], label: "ページをすばやく検索して移動" },
      { keys: ["⌘", "N"], label: "新しいページを作成" },
      { keys: ["⌘", "\\"], label: "サイドバーを表示 / 非表示" },
      { keys: ["⌘", "["], label: "前のページに戻る" },
      { keys: ["⌘", "]"], label: "次のページに進む" },
      { keys: ["⌘", "⌥", "← / →"], label: "開いているタブを前後に切り替え" },
      { keys: ["⌘", "1〜9"], label: "指定番号のタブへ移動" },
      { keys: ["⌘", "W"], label: "現在のタブを閉じる（複数タブ表示時）" },
      { keys: ["⌘", "⇧", "L"], label: "ライト / ダークテーマを切り替え" },
      { keys: ["⌘", "⇧", "F"], label: "集中モード（サイドバー非表示）を切り替え" },
      { keys: ["⌘", "/"], label: "キーボードショートカット一覧を開く" },
    ],
  },
  {
    id: "editor",
    title: "編集・検索",
    items: [
      { keys: ["⌘", "F"], label: "ページ内を検索・置換" },
      { keys: ["⌘", "B"], label: "太字" },
      { keys: ["⌘", "I"], label: "斜体" },
      { keys: ["⌘", "K"], label: "選択テキストにリンクを設定" },
      { keys: ["⌘", "Z"], label: "元に戻す（Undo）" },
      { keys: ["⌘", "⇧", "Z"], label: "やり直す（Redo）" },
      { keys: ["⌥", "↑ / ↓"], label: "現在のブロックを上下に移動" },
      { keys: ["⌘", "⇧", "D"], label: "現在のブロックを複製" },
      { keys: ["⌘", "⇧", "⌫"], label: "現在のブロックを削除" },
      { keys: ["Esc"], label: "ダイアログ・メニュー・検索バーを閉じる" },
    ],
  },
  {
    id: "markdown",
    title: "スラッシュコマンド・Markdown",
    items: [
      { keys: ["/"], label: "ブロック挿入メニューを開く" },
      { keys: ["/toc"], label: "見出しから目次リストを自動挿入" },
      { keys: ["/today"], label: "今日の日付 (/now で現在日時) を挿入" },
      { keys: ["/meeting"], label: "議事録・意思決定(/decision)・バグ(/bug)・1on1(/1on1)雛形" },
      { keys: ["/callout"], label: "コールアウト（メモ・ヒント/tip・注意/warning）を挿入" },
      { keys: ["/table"], label: "簡易表を挿入" },
      { keys: ["/2col"], label: "2カラム（/3col で3カラム）段組みを挿入" },
      { keys: ["# "], label: "見出し 1（## / ### で見出し 2・3）" },
      { keys: ["- "], label: "箇条書きリスト" },
      { keys: ["[] "], label: "To-do チェックリスト" },
      { keys: ["> "], label: "トグルブロック" },
      { keys: ["| "], label: "引用ブロック" },
    ],
  },
];
