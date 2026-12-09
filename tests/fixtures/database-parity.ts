import { createViewIntent, viewPatchIntent } from "../../src/database/settings-panel-intents";
import { applySettingsIntent } from "../../src/renderer/settings-intent";
import type { DatabaseChartSettings } from "../../src/shared/database-chart";
import { emptyDatabase, type DatabaseSettings, type RecordRow } from "../../src/shared/types";

const { rows: _rows, ...defaults } = emptyDatabase();

export const r5Settings: DatabaseSettings = { ...defaults, properties: [
  { id: "note", name: "メモ", type: "text" }, { id: "estimate", name: "見積", type: "number" },
  { id: "done", name: "完了", type: "checkbox" },
] };
export const r5Values = { note: "hello", estimate: 3, done: false };

export const chartSettingsFixture: DatabaseSettings = {
  ...defaults,
  properties: [
    { id: "tag", name: "分類", type: "select", options: ["keep", "skip"] },
    { id: "amount", name: "金額", type: "number" },
    { id: "flag", name: "完了", type: "checkbox" },
  ],
};
export const pie: DatabaseChartSettings = {
  type: "pie",
  categoryPropertyId: "tag",
  aggregation: { kind: "sum", propertyId: "amount" },
};
export function chartSettings(base: DatabaseSettings, chart = pie) {
  const added = applySettingsIntent(base, createViewIntent(base, "chart"));
  return applySettingsIntent(added, viewPatchIntent(added.views.at(-1)!, { chart }));
}

export const subitemTitles = { owner: "Projects", parent: "Parent", child: "Child" };
export const legacyVersionRow: RecordRow = { id: "legacy-row", title: "safe", values: {} };
export const migratedRows = (collisionId: string): RecordRow[] => [
  { id: collisionId, title: "A row", values: { status: "a" } },
  { id: "history-only", title: "old", values: {} },
];
