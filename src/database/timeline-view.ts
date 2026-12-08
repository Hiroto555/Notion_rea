import type { Property, RecordProjection } from "../shared/types";

export interface TimelineBar {
  pageId: string;
  title: string;
  icon: string;
  dateStr: string;
  dayOffset: number;
}

export interface TimelineModel {
  dateProperty: Property | null;
  startDate: string;
  days: string[];
  daysPerTick: number;
  todayIndex: number;
  bars: TimelineBar[];
  undated: RecordProjection[];
}

function parseIsoDate(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!match) return null;
  const d = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatUtcDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function diffDays(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

export function buildTimelineModel(
  rows: readonly RecordProjection[],
  properties: readonly Property[],
  preferredDatePropertyId?: string,
  now = new Date(),
): TimelineModel {
  const dateProperty =
    properties.find(
      (p) => p.id === preferredDatePropertyId && p.type === "date",
    ) ??
    properties.find((p) => p.type === "date") ??
    null;

  const todayUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );

  if (!dateProperty) {
    return {
      dateProperty: null,
      startDate: formatUtcDate(todayUtc),
      days: [],
      daysPerTick: 1,
      todayIndex: -1,
      bars: [],
      undated: [...rows],
    };
  }

  const dated: Array<{ row: RecordProjection; date: Date; dateStr: string }> =
    [];
  const undated: RecordProjection[] = [];

  for (const row of rows) {
    const parsed = parseIsoDate(row.values[dateProperty.id]);
    if (parsed) {
      dated.push({ row, date: parsed, dateStr: formatUtcDate(parsed) });
    } else {
      undated.push(row);
    }
  }

  let minDate = todayUtc;
  let maxDate = todayUtc;
  for (const entry of dated) {
    if (entry.date < minDate) minDate = entry.date;
    if (entry.date > maxDate) maxDate = entry.date;
  }

  // Keep the full date range while bounding the number of rendered ticks.
  const start = new Date(minDate.getTime() - 2 * 86_400_000);
  const rawSpan = Math.max(14, diffDays(start, maxDate) + 4);
  const daysPerTick = Math.ceil(rawSpan / 90);
  const ticks = Math.ceil(rawSpan / daysPerTick);

  const days: string[] = [];
  for (let i = 0; i < ticks; i++) {
    days.push(formatUtcDate(new Date(start.getTime() + i * daysPerTick * 86_400_000)));
  }

  const todayStr = formatUtcDate(todayUtc);
  const todayIndex = Math.floor(diffDays(start, todayUtc) / daysPerTick);

  const bars: TimelineBar[] = dated
    .map(({ row, date, dateStr }) => ({
      pageId: row.pageId,
      title: row.title || "無題",
      icon: row.icon || "📄",
      dateStr,
      dayOffset: diffDays(start, date),
    }))
    .sort((a, b) => a.dayOffset - b.dayOffset);

  return {
    dateProperty,
    startDate: days[0] ?? todayStr,
    days,
    daysPerTick,
    todayIndex,
    bars,
    undated,
  };
}

export interface SmartTextMeta {
  kind: "url" | "email" | "multiselect" | "text";
  href?: string;
  tokens?: string[];
}

export function detectSmartTextMeta(raw: unknown): SmartTextMeta {
  if (typeof raw !== "string") return { kind: "text" };
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "text" };
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return { kind: "url", href: trimmed };
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return { kind: "email", href: `mailto:${trimmed}` };
  }
  if (trimmed.includes(",")) {
    const tokens = trimmed
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length >= 2 && tokens.every((t) => t.length <= 24)) {
      return { kind: "multiselect", tokens };
    }
  }
  return { kind: "text" };
}
