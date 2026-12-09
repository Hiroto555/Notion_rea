import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { DatabasePresentation } from "../src/database/DatabasePresentation";
import { DatabaseSettingsPanel } from "../src/database/DatabaseSettingsPanel";
import { buildChart, pieFractions } from "../src/database/chart-view";
import { displayOf, visibleRecords } from "../src/database/database-ui";
import {
  createViewIntent,
  duplicateViewIntent,
  viewPatchIntent,
} from "../src/database/settings-panel-intents";
import { summarizeView } from "../src/database/settings-menu/summaries";
import {
  commitDatabaseOperation,
  readDatabaseSnapshot,
} from "../src/persistence/database-operations";
import {
  previewPropertyOperation,
  commitPropertyOperation,
} from "../src/persistence/property-operations";
import { RecordLifecycle } from "../src/persistence/record-lifecycle";
import { RecordRepository } from "../src/persistence/record-repository";
import { Store } from "../src/persistence/store";
import { applySettingsIntent } from "../src/renderer/settings-intent";
import type { DatabaseChartSettings } from "../src/shared/database-chart";
import { prepareDatabaseCreation } from "../src/shared/database-operation";
import {
  parsePendingJournal,
  serializePendingJournal,
} from "../src/shared/pending-journal";
import { preparePropertyOperation } from "../src/shared/property-operation";
import {
  emptyDatabase,
  type DatabaseCallbacks,
  type DatabaseProjection,
  type DatabaseSettings,
  type RecordRow,
} from "../src/shared/types";

const { rows: _rows, ...defaults } = emptyDatabase();
const settings: DatabaseSettings = {
  ...defaults,
  properties: [
    { id: "tag", name: "分類", type: "select", options: ["keep", "skip"] },
    { id: "amount", name: "金額", type: "number" },
    { id: "flag", name: "完了", type: "checkbox" },
  ],
};
const pie: DatabaseChartSettings = {
  type: "pie",
  categoryPropertyId: "tag",
  aggregation: { kind: "sum", propertyId: "amount" },
};

function chartSettings(base: DatabaseSettings, chart = pie) {
  const added = applySettingsIntent(base, createViewIntent(base, "chart"));
  return applySettingsIntent(
    added,
    viewPatchIntent(added.views.at(-1)!, { chart }),
  );
}

it("counts unset categories separately from unchecked and sums only numeric values", () => {
  const rows: Pick<RecordRow, "values">[] = [
    { values: { flag: false, amount: -2 } },
    { values: { flag: false, amount: 0 } },
    { values: { flag: true, amount: 3.25 } },
    { values: { flag: true, amount: "100" } },
    { values: {} },
  ];
  const chart = { ...pie, categoryPropertyId: "flag" };
  expect(buildChart(chart, settings.properties, rows)).toEqual({
    buckets: [
      { key: false, label: "未チェック", value: -2 },
      { key: true, label: "チェック済み", value: 3.25 },
      { key: null, label: "（未入力）", value: 0 },
    ],
  });
  expect(
    buildChart(
      { ...chart, aggregation: { kind: "count" } },
      settings.properties,
      rows,
    ),
  ).toMatchObject({ buckets: [{ value: 2 }, { value: 2 }, { value: 1 }] });
  expect(buildChart(chart, settings.properties, [])).toEqual({
    error: "empty",
  });
  expect(
    buildChart(
      chart,
      settings.properties.filter(({ id }) => id !== "flag"),
      rows,
    ),
  ).toEqual({ error: "category" });
  expect(
    buildChart(
      chart,
      settings.properties.map((property) =>
        property.id === "amount" ? { ...property, type: "text" } : property,
      ),
      rows,
    ),
  ).toEqual({ error: "measure" });
});

it("does not draw invalid pies or overflow otherwise drawable proportions", () => {
  expect(pieFractions([-1, 2])).toBeNull();
  expect(pieFractions([0, 0])).toBeNull();
  expect(pieFractions([0, Number.MAX_VALUE, Number.MAX_VALUE])).toEqual([
    0, 0.5, 0.5,
  ]);
  const row = { values: { tag: "keep", amount: Number.MAX_VALUE } };
  expect(buildChart(pie, settings.properties, [row, row])).toEqual({
    error: "overflow",
  });
});

it("cancels balanced decimal amounts without hiding genuine negative totals", () => {
  const rows = [-0.1, -0.2, 0.3].map((amount) => ({
    values: { tag: "keep", amount },
  }));
  const totals = (extra: number) => {
    const chart = buildChart(pie, settings.properties, [
      ...rows,
      { values: { tag: "keep", amount: extra } },
      { values: { tag: "skip", amount: 1 } },
    ]);
    if ("error" in chart) throw new Error(chart.error);
    return chart.buckets.map(({ value }) => value);
  };
  expect(totals(0)).toEqual([0, 1]);
  expect(pieFractions(totals(0))).toEqual([0, 1]);
  expect(totals(-1e-20)).toEqual([-1e-20, 1]);
  expect(pieFractions(totals(-1e-20))).toBeNull();
});

it("replays a JSON-safe first chart edit and detects conflicting settings", () => {
  const added = applySettingsIntent(
    settings,
    createViewIntent(settings, "chart"),
  );
  const patch = viewPatchIntent(added.views.at(-1)!, { chart: pie });
  const journal = {
    format: "folio-pending-journal",
    schemaVersion: 1,
    use: "manual-inspection-only",
    capturedThrough: 1,
    failedIds: [],
    entries: [
      {
        kind: "settingsIntent",
        seq: 1,
        id: "owner",
        observedRevision: 3,
        observedKnown: true,
        intent: patch,
      },
    ],
  } as Parameters<typeof serializePendingJournal>[0];
  expect(parsePendingJournal(serializePendingJournal(journal))).toEqual(
    journal,
  );
  const saved = applySettingsIntent(added, patch);
  expect(saved.views.at(-1)?.chart).toEqual(pie);
  expect(() => applySettingsIntent(saved, patch)).toThrow(/conflict/i);
});

it("renders the same filtered records in editable and read-only charts without exposing read-only controls", () => {
  const configured = chartSettings(settings);
  const view = configured.views.at(-1)!;
  const filtered = applySettingsIntent(
    configured,
    viewPatchIntent(view, {
      filterText: "match",
      groupBy: { propertyId: "tag", direction: "desc" },
      filter: {
        ...view.filter,
        conditions: [
          {
            kind: "condition",
            id: "rule",
            propertyId: "tag",
            operator: "equals",
            value: "keep",
          },
        ],
      },
    }),
  );
  const record = (
    pageId: string,
    title: string,
    tag: string,
    amount: number,
    deletedAt: number | null = null,
  ) => ({
    pageId,
    databasePageId: "db",
    revision: 0,
    position: 0,
    title,
    values: { tag, amount },
    icon: "",
    deletedAt,
  });
  const value: DatabaseProjection = {
    revision: 0,
    settings: filtered,
    records: [
      record("visible", "match", "keep", -7),
      record("excluded", "match", "skip", 40),
      record("not-matching", "not found", "keep", 20),
      record("deleted", "match", "keep", 30, 1),
    ],
  };
  expect(visibleRecords(displayOf(value)).map(({ pageId }) => pageId)).toEqual([
    "visible",
  ]);
  const callbacks: DatabaseCallbacks = {
    openRecord: vi.fn(),
    createRecord: vi.fn(),
    patchRecord: vi.fn(),
    trashRecord: vi.fn(),
    restoreRecord: vi.fn(),
    duplicateRecord: vi.fn(),
    updateSettings: vi.fn(),
  };
  for (const readOnly of [true, false]) {
    const html = renderToStaticMarkup(
      createElement(DatabasePresentation, {
        databasePageId: "db",
        value,
        callbacks,
        readOnly,
      }),
    );
    expect(html).toContain("円グラフの集計表");
    expect(html).toContain("<td>-7</td>");
    expect(html).toContain("円グラフを表示できません");
    expect(html).not.toContain("conic-gradient(");
    expect(html.includes("チャート設定")).toBe(!readOnly);
    expect(html).not.toContain('aria-label="グループ化"');
    expect(html.includes("以前のグループ設定を解除")).toBe(!readOnly);
  }
  const filteredView = filtered.views.at(-1)!;
  expect(summarizeView(filteredView, filtered.properties).group).toBeNull();
  expect(
    summarizeView({ ...filteredView, type: "table" }, filtered.properties)
      .group?.text,
  ).toBe("分類 降順");
  const panel = renderToStaticMarkup(
    createElement(DatabaseSettingsPanel, {
      settings: {
        ...filtered,
        properties: filtered.properties.filter(({ id }) => id !== "amount"),
      },
      onIntent: vi.fn(),
    }),
  );
  expect(panel).toContain("利用できない列（選択し直してください）");
  expect(panel).toContain("以前のグループ設定を解除");
  const withBar = applySettingsIntent(
    filtered,
    viewPatchIntent(filtered.views.at(-1)!, { chart: { ...pie, type: "bar" } }),
  );
  const html = renderToStaticMarkup(
    createElement(DatabasePresentation, {
      databasePageId: "db",
      value: { ...value, settings: withBar },
      callbacks,
      readOnly: true,
    }),
  );
  expect(html).toContain("棒グラフの集計表");
  expect(html).toContain("left:0%;width:100%");
});

it("persists settings and copies in SQLite, keeping deleted column references available for reconfiguration", () => {
  const root = mkdtempSync(join(tmpdir(), "folio-chart-"));
  const path = join(root, "workspace.sqlite");
  let store = new Store(path);
  onTestFinished(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const owner = commitDatabaseOperation(
    store,
    prepareDatabaseCreation("Chart DB", null, settings),
  ).page!;
  new RecordRepository(store).create(owner.id, "Example", {
    tag: "keep",
    amount: 5,
  });
  const configured = chartSettings(
    readDatabaseSnapshot(store, owner.id).database.settings,
  );
  const copied = applySettingsIntent(
    configured,
    duplicateViewIntent(configured, configured.activeViewId),
  );
  expect(copied.activeViewId).not.toBe(configured.activeViewId);
  const save = commitDatabaseOperation(store, {
    operationId: randomUUID(),
    sessionId: randomUUID(),
    seq: 1,
    command: {
      kind: "updateDatabase",
      databasePageId: owner.id,
      revision: owner.revision,
      patch: {},
      settings: copied,
    },
  });
  expect(save.status).toBe("applied");
  const duplicate = new RecordLifecycle(store).duplicateDatabase(
    owner.id,
    save.page!.revision,
  );
  store.close();
  store = new Store(path);
  const reloaded = readDatabaseSnapshot(store, owner.id).database;
  expect(reloaded.settings).toEqual(copied);
  expect(reloaded.settings.views.map((item) => item.chart)).toEqual([
    undefined,
    pie,
    pie,
  ]);
  expect(readDatabaseSnapshot(store, duplicate.id).database.settings).toEqual(
    copied,
  );
  expect(
    buildChart(
      pie,
      reloaded.settings.properties,
      visibleRecords(displayOf(reloaded)),
    ),
  ).toMatchObject({ buckets: [{ label: "keep", value: 5 }] });
  const preview = previewPropertyOperation(store, {
    type: "property:preview",
    databasePageId: owner.id,
    revision: reloaded.revision,
    change: { kind: "remove", propertyId: "tag" },
  });
  expect(preview.ok).toBe(true);
  const removed = commitPropertyOperation(
    store,
    preparePropertyOperation(preview.command!),
  );
  expect(removed.status).toBe("applied");
  const after = displayOf(readDatabaseSnapshot(store, owner.id).database);
  expect(after.view.chart).toEqual(pie);
  expect(
    buildChart(pie, after.settings.properties, visibleRecords(after)),
  ).toEqual({ error: "category" });
});
