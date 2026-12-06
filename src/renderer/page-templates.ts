import type { Doc } from "../shared/types";

export interface PageTemplate {
  title: string;
  icon: string;
  description: string;
  doc: Doc;
}

export const PAGE_TEMPLATES: readonly PageTemplate[] = [
  {
    title: "ミーティングノート",
    icon: "📝",
    description: "アジェンダ・決定事項・アクション",
    doc: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "アジェンダ" }] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "今日、話し合うこと" }] }] },
          ],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "決まったこと" }] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "合意事項・決定内容" }] }] },
          ],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "次のアクション" }] },
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "担当者と期限を添えて記録する" }] }] },
          ],
        },
      ],
    },
  },
  {
    title: "プロジェクト計画",
    icon: "🎯",
    description: "目的・マイルストーン・リスク管理",
    doc: {
      type: "doc",
      content: [
        {
          type: "callout",
          attrs: { tone: "tip" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "このプロジェクトで達成したいゴールを1〜2行で書きます。" }] }],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "背景と目的" }] },
        { type: "paragraph", content: [{ type: "text", text: "解決したい課題と期待する成果" }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "マイルストーン" }] },
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "要件定義・設計レビュー" }] }] },
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "実装・テスト完了" }] }] },
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "リリース・振り返り" }] }] },
          ],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "リスクと対策" }] },
        { type: "paragraph", content: [{ type: "text", text: "想定されるブロッカーと回避策" }] },
      ],
    },
  },
  {
    title: "週次レビュー",
    icon: "📅",
    description: "成果・学び・来週の優先事項",
    doc: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "今週のハイライト" }] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "完了したこと・うまくいったこと" }] }] },
          ],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "課題と学び" }] },
        { type: "paragraph", content: [{ type: "text", text: "詰まった点や次に活かしたい気づき" }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "来週のトップ3" }] },
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "最優先タスク 1" }] }] },
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "最優先タスク 2" }] }] },
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "最優先タスク 3" }] }] },
          ],
        },
      ],
    },
  },
  {
    title: "意思決定ログ (ADR)",
    icon: "⚖️",
    description: "背景・選択肢・トレードオフ・決定",
    doc: {
      type: "doc",
      content: [
        {
          type: "callout",
          attrs: { tone: "note" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "ステータス: 提案中 / 承認済み" }] }],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "コンテキスト（背景）" }] },
        { type: "paragraph", content: [{ type: "text", text: "なぜ今この意思決定が必要なのか" }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "検討した選択肢" }] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "案A: メリット / デメリット" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "案B: メリット / デメリット" }] }] },
          ],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "決定と影響" }] },
        { type: "paragraph", content: [{ type: "text", text: "採用した案とその理由" }] },
      ],
    },
  },
  {
    title: "バグレポート",
    icon: "🐛",
    description: "再現手順・期待動作・原因調査",
    doc: {
      type: "doc",
      content: [
        {
          type: "callout",
          attrs: { tone: "warning" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "影響範囲・重要度をここに記載します。" }] }],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "再現手順" }] },
        {
          type: "orderedList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "画面を開く" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "問題が発生する操作を実行する" }] }] },
          ],
        },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "期待する動作 / 実際の動作" }] },
        { type: "paragraph", content: [{ type: "text", text: "期待: 〜 / 実際: 〜" }] },
      ],
    },
  },
  {
    title: "1on1 メモ",
    icon: "💬",
    description: "近況・相談・フォローアップ",
    doc: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "最近の調子・トピック" }] },
        { type: "paragraph", content: [{ type: "text", text: "良かったこと・気になっていること" }] },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "相談・キャリア・フィードバック" }] },
        { type: "paragraph" },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "次回までのアクション" }] },
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "フォローアップ項目" }] }] },
          ],
        },
      ],
    },
  },
];
