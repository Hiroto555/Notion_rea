import type { DatabaseChartSettings } from "../shared/database-chart";
import type { FilterValue, Property } from "../shared/types";

export const isChartCategory = (property: Property) =>
  property.type !== "number";

type Bucket = { key: string | boolean | null; label: string; value: number };
type ChartError = "category" | "measure" | "empty" | "overflow";

export function buildChart(
  settings: DatabaseChartSettings,
  properties: readonly Property[],
  rows: readonly { values: Readonly<Record<string, FilterValue>> }[],
): { buckets: Bucket[] } | { error: ChartError } {
  const category = properties.find(
    (property) =>
      property.id === settings.categoryPropertyId && isChartCategory(property),
  );
  if (!category) return { error: "category" };
  const aggregation = settings.aggregation;
  const measure =
    aggregation.kind === "sum"
      ? properties.find(
          (property) =>
            property.id === aggregation.propertyId &&
            property.type === "number",
        )
      : undefined;
  if (aggregation.kind === "sum" && !measure) return { error: "measure" };
  if (!rows.length) return { error: "empty" };

  const buckets = new Map<Bucket["key"], Bucket>();
  for (const { values } of rows) {
    const raw = Object.hasOwn(values, category.id)
      ? values[category.id]
      : undefined;
    const key =
      category.type === "checkbox"
        ? typeof raw === "boolean"
          ? raw
          : null
        : typeof raw === "string" && raw !== ""
          ? raw
          : null;
    const label =
      key === null
        ? "（未入力）"
        : typeof key === "boolean"
          ? key
            ? "チェック済み"
            : "未チェック"
          : key;
    const bucket = buckets.get(key) ?? { key, label, value: 0 };
    const amount = measure
      ? Object.hasOwn(values, measure.id)
        ? values[measure.id]
        : undefined
      : 1;
    if (typeof amount === "number" && Number.isFinite(amount))
      bucket.value += amount;
    if (!Number.isFinite(bucket.value)) return { error: "overflow" };
    buckets.set(key, bucket);
  }
  return { buckets: [...buckets.values()] };
}

export function pieFractions(values: readonly number[]): number[] | null {
  if (values.some((value) => value < 0)) return null;
  const max = values.reduce((largest, value) => Math.max(largest, value), 0);
  if (max === 0) return null;
  const scaled = values.map((value) => value / max);
  const total = scaled.reduce((sum, value) => sum + value, 0);
  return scaled.map((value) => value / total);
}
