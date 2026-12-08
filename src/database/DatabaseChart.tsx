import { useState } from "react";
import {
  DEFAULT_CHART,
  type DatabaseChartSettings,
} from "../shared/database-chart";
import type { FilterValue, Property } from "../shared/types";
import { buildChart, isChartCategory, pieFractions } from "./chart-view";
import "./database-chart.css";

type ChartProps = {
  settings: DatabaseChartSettings | null | undefined;
  properties: readonly Property[];
};

function ColumnSelect({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: string | null;
  choices: readonly Property[];
  onChange: (id: string | null) => void;
}) {
  return (
    <label>
      {label}
      <select
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value || null)}
      >
        <option value="">選択してください</option>
        {value && !choices.some((property) => property.id === value) && (
          <option value={value} disabled>
            利用できない列（選択し直してください）
          </option>
        )}
        {choices.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function DatabaseChartControls({
  settings,
  properties,
  onChange,
  onClearGrouping,
}: ChartProps & {
  onChange: (settings: DatabaseChartSettings) => void;
  onClearGrouping?: () => void;
}) {
  const chart = settings ?? DEFAULT_CHART;
  const aggregation = chart.aggregation;
  return (
    <fieldset className="r3-chart-controls">
      <legend>チャート設定</legend>
      <label>
        グラフの種類
        <select
          value={chart.type}
          onChange={(event) =>
            onChange({
              ...chart,
              type: event.target.value === "pie" ? "pie" : "bar",
            })
          }
        >
          <option value="bar">棒グラフ</option>
          <option value="pie">円グラフ</option>
        </select>
      </label>
      <ColumnSelect
        label="分類列"
        value={chart.categoryPropertyId}
        choices={properties.filter(isChartCategory)}
        onChange={(id) => onChange({ ...chart, categoryPropertyId: id })}
      />
      <label>
        集計方法
        <select
          value={aggregation.kind}
          onChange={(event) =>
            onChange({
              ...chart,
              aggregation:
                event.target.value === "sum"
                  ? { kind: "sum", propertyId: null }
                  : { kind: "count" },
            })
          }
        >
          <option value="count">件数</option>
          <option value="sum">合計</option>
        </select>
      </label>
      {aggregation.kind === "sum" && (
        <ColumnSelect
          label="集計する数値列"
          value={aggregation.propertyId}
          choices={properties.filter((property) => property.type === "number")}
          onChange={(id) =>
            onChange({ ...chart, aggregation: { kind: "sum", propertyId: id } })
          }
        />
      )}
      {onClearGrouping && (
        <button type="button" onClick={onClearGrouping}>
          以前のグループ設定を解除
        </button>
      )}
    </fieldset>
  );
}

const errors = {
  category: "チャート設定で利用できる分類列を選択してください。",
  measure: "チャート設定で集計する数値列を選択してください。",
  empty: "検索・フィルターに一致するデータがありません。",
  overflow: "集計値が数値の範囲を超えています。",
};
const PAGE_SIZE = 24;
const colorOf = (index: number) => `hsl(${(index * 137.508) % 360} 60% 50%)`;
const numberFormat = new Intl.NumberFormat("ja-JP", {
  maximumSignificantDigits: 16,
});

export function DatabaseChart({
  settings,
  properties,
  rows,
}: ChartProps & {
  rows: readonly { values: Readonly<Record<string, FilterValue>> }[];
}) {
  const [page, setPage] = useState(0);
  const chart = settings ?? DEFAULT_CHART;
  const result = buildChart(chart, properties, rows);
  const title = chart.type === "bar" ? "棒グラフ" : "円グラフ";
  if ("error" in result)
    return <p className="r3-chart-message">{errors[result.error]}</p>;
  const { buckets } = result;
  const lastPage = Math.ceil(buckets.length / PAGE_SIZE) - 1;
  const visiblePage = Math.min(page, lastPage);
  const start = visiblePage * PAGE_SIZE;
  const showBars = chart.type === "bar";
  const largePie = chart.type === "pie" && buckets.length > PAGE_SIZE;
  const fractions =
    chart.type === "pie" && !largePie
      ? pieFractions(buckets.map(({ value }) => value))
      : null;
  let min = 0,
    max = 0;
  if (showBars)
    for (const { value } of buckets) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  const scale = Math.max(-min, max) || 1;
  const scaledMin = min / scale;
  const range = max / scale - scaledMin || 1;
  const position = (value: number) =>
    ((value / scale - scaledMin) / range) * 100;
  const zero = position(0);
  let sweep = 0;
  const stops = fractions?.flatMap((fraction, index) => {
    if (fraction === 0) return [];
    const start = sweep;
    sweep += fraction * 100;
    return [`${colorOf(index)} ${start}% ${sweep}%`];
  });

  return (
    <section className="r3-chart" aria-label={title}>
      {largePie ? (
        <p>
          {PAGE_SIZE} 分類を超えるため、棒グラフまたは集計表で確認してください。
        </p>
      ) : chart.type === "pie" ? (
        stops ? (
          <div
            className="r3-chart-pie"
            aria-hidden="true"
            style={{ background: `conic-gradient(${stops.join(",")})` }}
          />
        ) : (
          <p>
            負の集計値を含むか、合計が 0
            のため、円グラフを表示できません。棒グラフまたは集計表で確認してください。
          </p>
        )
      ) : null}
      <table>
        <caption>{title}の集計表</caption>
        <thead>
          <tr>
            <th scope="col">分類</th>
            <th scope="col">
              {chart.aggregation.kind === "count" ? "件数" : "合計"}
            </th>
            {showBars && <th aria-hidden="true" />}
          </tr>
        </thead>
        <tbody>
          {buckets
            .slice(start, start + PAGE_SIZE)
            .map(({ key, label, value }, index) => {
              const end = position(value);
              return (
                <tr key={JSON.stringify(key)}>
                  <th scope="row">
                    {fractions && value > 0 && (
                      <span
                        className="r3-chart-swatch"
                        aria-hidden="true"
                        style={{ background: colorOf(index) }}
                      />
                    )}
                    {label}
                  </th>
                  <td>{numberFormat.format(value)}</td>
                  {showBars && (
                    <td className="r3-chart-bar-cell" aria-hidden="true">
                      <div className="r3-chart-track">
                        <span
                          className="r3-chart-bar"
                          style={{
                            left: `${Math.min(zero, end)}%`,
                            width: `${Math.abs(end - zero)}%`,
                          }}
                        />
                        <span
                          className="r3-chart-zero"
                          style={{ left: `${zero}%` }}
                        />
                      </div>
                    </td>
                  )}
                </tr>
              );
            })}
        </tbody>
      </table>
      {lastPage > 0 && (
        <nav className="r3-chart-pages" aria-label="集計表のページ">
          <button
            type="button"
            disabled={visiblePage === 0}
            onClick={() => setPage(visiblePage - 1)}
          >
            前へ
          </button>
          <span>
            {visiblePage + 1} / {lastPage + 1}
          </span>
          <button
            type="button"
            disabled={visiblePage === lastPage}
            onClick={() => setPage(visiblePage + 1)}
          >
            次へ
          </button>
        </nav>
      )}
    </section>
  );
}
