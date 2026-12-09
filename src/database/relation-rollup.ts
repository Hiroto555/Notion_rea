import { rendererUiStorage } from "../shared/renderer-ui-storage";
export type RollupAggregation =
  | "count"
  | "count_unique"
  | "sum"
  | "avg"
  | "min"
  | "max"
  | "percent_checked"
  | "show_original";

export interface RelationColumnDef {
  id: string;
  name: string;
}

export interface RollupColumnDef {
  id: string;
  name: string;
  relationColumnId: string;
  propertyKey: string;
  propertyDatabaseId?: string;
  aggregation: RollupAggregation;
}

export interface RelatedItem {
  id: string;
  databasePageId?: string;
  title: string;
  icon?: string;
  values?: Readonly<Record<string, string | number | boolean>>;
}

export interface DatabaseRelationConfig {
  relations: RelationColumnDef[];
  rollups: RollupColumnDef[];
  /** relationColumnId -> sourceRowPageId -> targetIds[] */
  links: Record<string, Record<string, string[]>>;
}

export const ROLLUP_AGGREGATION_LABELS: Record<RollupAggregation, string> = {
  count: "件数",
  count_unique: "ユニーク数",
  sum: "合計",
  avg: "平均",
  min: "最小",
  max: "最大",
  percent_checked: "完了率 (%)",
  show_original: "一覧表示",
};

const STORAGE_PREFIX = "folio.db-relations.v1:";

export function emptyRelationConfig(): DatabaseRelationConfig {
  return { relations: [], rollups: [], links: {} };
}

export function getLinkedIds(
  links: Readonly<Record<string, Record<string, string[]>>>,
  relationId: string,
  sourceRowId: string,
): string[] {
  return links[relationId]?.[sourceRowId] ?? [];
}

export function linkRelationRecord(
  config: DatabaseRelationConfig,
  relationId: string,
  sourceRowId: string,
  targetId: string,
): DatabaseRelationConfig {
  if (!relationId || !sourceRowId || !targetId) return config;
  const relMap = config.links[relationId] ?? {};
  const existing = relMap[sourceRowId] ?? [];
  if (existing.includes(targetId)) return config;
  return {
    ...config,
    links: {
      ...config.links,
      [relationId]: {
        ...relMap,
        [sourceRowId]: [...existing, targetId],
      },
    },
  };
}

export function unlinkRelationRecord(
  config: DatabaseRelationConfig,
  relationId: string,
  sourceRowId: string,
  targetId: string,
): DatabaseRelationConfig {
  const relMap = config.links[relationId];
  if (!relMap) return config;
  const existing = relMap[sourceRowId];
  if (!existing || !existing.includes(targetId)) return config;
  return {
    ...config,
    links: {
      ...config.links,
      [relationId]: {
        ...relMap,
        [sourceRowId]: existing.filter((id) => id !== targetId),
      },
    },
  };
}

function extractItemValue(
  item: RelatedItem,
  propertyKey: string,
): string | number | boolean | undefined {
  if (!propertyKey || propertyKey === "title") return item.title;
  return item.values?.[propertyKey];
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 100) / 100;
  return rounded.toLocaleString("ja-JP");
}

export function computeRollupValue(
  rollup: RollupColumnDef,
  linkedItems: readonly RelatedItem[],
): string {
  if (rollup.aggregation === "count") {
    return String(linkedItems.length);
  }
  const items = rollup.propertyDatabaseId ? linkedItems.filter(item => item.databasePageId === rollup.propertyDatabaseId) : linkedItems;
  if (items.length === 0) {
    return rollup.aggregation === "percent_checked" ? "0%" : "—";
  }

  const rawValues = items
    .map((item) => extractItemValue(item, rollup.propertyKey))
    .filter((v): v is string | number | boolean => v !== undefined && v !== "");

  switch (rollup.aggregation) {
    case "show_original":
      return rawValues.map((v) => String(v)).join(", ") || "—";
    case "count_unique":
      return String(new Set(rawValues.map((v) => String(v))).size);
    case "percent_checked": {
      const checked = items.filter((item) => {
        const v = extractItemValue(item, rollup.propertyKey);
        return v === true || v === "true" || v === 1;
      }).length;
      return `${Math.round((checked / items.length) * 100)}%`;
    }
    case "sum":
    case "avg":
    case "min":
    case "max": {
      const nums = rawValues
        .map((v) => (typeof v === "number" ? v : Number(v)))
        .filter((n) => Number.isFinite(n));
      if (nums.length === 0) return "—";
      if (rollup.aggregation === "sum") {
        return formatNumber(nums.reduce((acc, n) => acc + n, 0));
      }
      if (rollup.aggregation === "avg") {
        return formatNumber(nums.reduce((acc, n) => acc + n, 0) / nums.length);
      }
      if (rollup.aggregation === "min") {
        return formatNumber(Math.min(...nums));
      }
      return formatNumber(Math.max(...nums));
    }
  }
}

export function loadRelationConfig(databasePageId?: string): DatabaseRelationConfig {
  if (!databasePageId || !rendererUiStorage()) {
    return emptyRelationConfig();
  }
  try {
    const raw = rendererUiStorage()?.getItem(STORAGE_PREFIX + databasePageId);
    if (!raw) return emptyRelationConfig();
    const parsed = JSON.parse(raw) as Partial<DatabaseRelationConfig>;
    return {
      relations: Array.isArray(parsed.relations) ? parsed.relations : [],
      rollups: Array.isArray(parsed.rollups) ? parsed.rollups : [],
      links: parsed.links && typeof parsed.links === "object" ? parsed.links : {},
    };
  } catch {
    return emptyRelationConfig();
  }
}

export function saveRelationConfig(
  databasePageId: string | undefined,
  config: DatabaseRelationConfig,
): void {
  if (!databasePageId || !rendererUiStorage()) {
    return;
  }
  try {
    rendererUiStorage()?.setItem(
      STORAGE_PREFIX + databasePageId,
      JSON.stringify(config),
    );
  } catch {
    // ignore storage quota errors
  }
}
