import type { DatabaseProjection, DatabaseSettings, FilterNode, Page, Property, RecordProjection } from "./types";
import { canonicalOperation } from "./save-contract";
import { convertPropertyValue, propertyChangeRequiresBackup,
  type PropertyChange, type PropertyCommand, type PropertyIssue,
  type PropertyPreviewRequest, type PropertyPreviewResult } from "./property-operation";

type PropertyPlanState = {
  page: Page;
  database: DatabaseProjection;
  records: { page: Page; record: RecordProjection }[];
};

function targetProperty(settings: DatabaseSettings, change: Exclude<PropertyChange, {kind: "reorder"}>): Property {
  if (change.kind === "add") {
    if (change.property.id === "title" || settings.properties.some((p) => p.id === change.property.id))
      throw new Error("列IDが既存の列または名前列と重複しています。");
    if (settings.properties.length >= 1000) throw new Error("列数の上限に達しています。");
    return structuredClone(change.property);
  }
  const before = settings.properties.find((p) => p.id === change.propertyId);
  if (!before) throw new Error("変更対象の列がありません。");
  if (change.kind === "rename") return {...before, name: change.name};
  if (change.kind === "remove") return before;
  return {id: before.id, name: before.name, type: change.type,
    ...(change.type === "select" ? {options: [...change.options!]} : {})};
}
function references(node: FilterNode, propertyId: string): boolean {
  return node.kind === "condition" ? node.propertyId === propertyId
    : node.conditions.some((child) => references(child, propertyId));
}
function viewImpacts(settings: DatabaseSettings, before: Property, after: Property) {
  const issues: PropertyIssue[] = [], warnings: PropertyIssue[] = [];
  for (const view of settings.views) {
    if (references(view.filter, before.id)) issues.push({viewId: view.id,
      message: `ビュー「${view.name}」のフィルターがこの列を使用しています。条件を変更または削除してから型を変更してください。`});
    if (view.sorts.some((sort) => sort.propertyId === before.id) || view.groupBy?.propertyId === before.id)
      warnings.push({viewId: view.id, message: `ビュー「${view.name}」の並べ替え・グループ条件は保持します。新しい型で順序やグループが変わることがあります。`});
    const grouped = settings.properties.find((p) => p.id === view.groupBy?.propertyId && p.type === "date");
    const calendar = grouped ?? settings.properties.find((p) => p.type === "date");
    if (view.type === "calendar" && calendar?.id === before.id && after.type !== "date")
      issues.push({viewId: view.id, message: `カレンダービュー「${view.name}」がこの日付列を使用しています。表示形式を変更してから型を変更してください。`});
    if (view.type === "board" && !view.groupBy && settings.properties.find((p) => p.type === "select")?.id === before.id && after.type !== "select")
      issues.push({viewId: view.id, message: `ボードビュー「${view.name}」がこの列を自動グループに使用しています。別のグループ列を指定してから型を変更してください。`});
  }
  return {issues, warnings};
}
/** Removing a column would leave the view conditions that consume it dangling,
 * so every reference is a blocking issue instead of a warning. */
function removalImpacts(settings: DatabaseSettings, property: Property) {
  const issues: PropertyIssue[] = [];
  for (const view of settings.views) {
    if (references(view.filter, property.id)) issues.push({viewId: view.id,
      message: `ビュー「${view.name}」のフィルターがこの列を使用しています。条件を削除してから列を削除してください。`});
    if (view.sorts.some((sort) => sort.propertyId === property.id) || view.groupBy?.propertyId === property.id)
      issues.push({viewId: view.id, message: `ビュー「${view.name}」の並べ替え・グループ条件がこの列を使用しています。条件を外してから列を削除してください。`});
    const grouped = settings.properties.find((p) => p.id === view.groupBy?.propertyId && p.type === "date");
    const calendar = grouped ?? settings.properties.find((p) => p.type === "date");
    if (view.type === "calendar" && calendar?.id === property.id)
      issues.push({viewId: view.id, message: `カレンダービュー「${view.name}」がこの日付列を使用しています。表示形式を変更してから列を削除してください。`});
    if (view.type === "board" && !view.groupBy && settings.properties.find((p) => p.type === "select")?.id === property.id)
      issues.push({viewId: view.id, message: `ボードビュー「${view.name}」がこの列を自動グループに使用しています。別のグループ列を指定してから列を削除してください。`});
  }
  return issues;
}
export function planPropertyChange(
  state: PropertyPlanState, input: Omit<PropertyPreviewRequest, "type">, previewHash: string,
): PropertyPreviewResult {
  const {change} = input, issues: PropertyIssue[] = [], warnings: PropertyIssue[] = [];
  if (state.page.revision !== input.revision) throw new Error("所有データベースが更新されています。プレビューを取り直してください。");
  if (!Number.isSafeInteger(state.page.revision + 1)) throw new Error("所有データベースのrevision上限です。");
  const property = change.kind === "reorder" ? undefined : targetProperty(state.database.settings, change);
  if (change.kind === "add" && state.records.some(({record}) => Object.hasOwn(record.values, property!.id)))
    throw new Error("追加する列IDに既存の未分類値があります。別の列IDを使用してください。");
  const changes: PropertyPreviewResult["changes"] = [];
  if (change.kind === "remove") {
    issues.push(...removalImpacts(state.database.settings, property!));
    for (const {page, record} of state.records) {
      if (!Number.isSafeInteger(page.revision + 1)) issues.push({pageId: page.id, title: page.title, message: "レコードのrevision上限です。"});
      const has = Object.hasOwn(record.values, change.propertyId);
      changes.push({pageId: page.id, title: page.title, deleted: page.deletedAt !== null,
        ...(has ? {before: record.values[change.propertyId]} : {}), changed: has});
    }
  }
  if (change.kind === "reorder") {
    const ids = state.database.settings.properties.map((p) => p.id);
    if (change.propertyIds.length !== ids.length || new Set(change.propertyIds).size !== change.propertyIds.length ||
        change.propertyIds.some((id) => !ids.includes(id)))
      throw new Error("列の並び順が現在の列と一致しません。プレビューを取り直してください。");
    if (change.propertyIds.every((id, i) => id === ids[i]))
      throw new Error("列の並び順に変更がありません。");
  }
  if (change.kind === "changeType") {
    const before = state.database.settings.properties.find((p) => p.id === change.propertyId)!;
    if (canonicalOperation(before) === canonicalOperation(property)) throw new Error("列の型・選択肢に変更がありません。");
    const impacts = viewImpacts(state.database.settings, before, property!);
    issues.push(...impacts.issues); warnings.push(...impacts.warnings);
    for (const {page, record} of state.records) {
      if (!Number.isSafeInteger(page.revision + 1)) issues.push({pageId: page.id, title: page.title, message: "レコードのrevision上限です。"});
      if (!Object.hasOwn(record.values, before.id)) {
        changes.push({pageId: page.id, title: page.title, deleted: page.deletedAt !== null, changed: false});
        continue;
      }
      const value = record.values[before.id], converted = convertPropertyValue(value, before, property!);
      if (!converted.ok) {
        issues.push({pageId: page.id, title: page.title, message: converted.message});
        changes.push({pageId: page.id, title: page.title, deleted: page.deletedAt !== null, before: value, changed: false});
      } else changes.push({pageId: page.id, title: page.title, deleted: page.deletedAt !== null,
        before: value, after: converted.value, changed: !Object.is(value, converted.value)});
    }
  }
  const command: PropertyCommand = {...structuredClone(input),
    recordRevisions: state.records.map(({page}) => ({pageId: page.id, revision: page.revision})),
    previewHash};
  return {ok: issues.length === 0, ...(issues.length ? {} : {command}), ...(property ? {property} : {}),
    changes, issues, warnings,
    recordCount: state.records.length, changedCount: changes.filter((entry) => entry.changed).length,
    requiresBackup: propertyChangeRequiresBackup(change.kind)};
}
