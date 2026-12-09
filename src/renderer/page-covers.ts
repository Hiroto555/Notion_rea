import { rendererUiStorage } from "../shared/renderer-ui-storage";
export interface CoverPreset {
  id: string;
  label: string;
  background: string;
}

export const PAGE_COVER_PRESETS: readonly CoverPreset[] = [
  {
    id: "aurora",
    label: "オーロラ",
    background: "linear-gradient(135deg, #0f172a 0%, #1d4ed8 45%, #06b6d4 100%)",
  },
  {
    id: "sunset",
    label: "サンセット",
    background: "linear-gradient(135deg, #f97316 0%, #ec4899 55%, #8b5cf6 100%)",
  },
  {
    id: "forest",
    label: "フォレスト",
    background: "linear-gradient(135deg, #064e3b 0%, #059669 50%, #34d399 100%)",
  },
  {
    id: "ocean",
    label: "オーシャン",
    background: "linear-gradient(135deg, #0c4a6e 0%, #0284c7 55%, #38bdf8 100%)",
  },
  {
    id: "lavender",
    label: "ラベンダー",
    background: "linear-gradient(135deg, #4c1d95 0%, #7c3aed 55%, #c4b5fd 100%)",
  },
  {
    id: "warm-paper",
    label: "ウォーム",
    background: "linear-gradient(135deg, #fef3c7 0%, #fde68a 50%, #fca5a5 100%)",
  },
  {
    id: "slate",
    label: "スレート",
    background: "linear-gradient(135deg, #1e293b 0%, #475569 55%, #94a3b8 100%)",
  },
  {
    id: "rose",
    label: "ローズ",
    background: "linear-gradient(135deg, #881337 0%, #e11d48 55%, #fda4af 100%)",
  },
];

const STORAGE_KEY = "folio.page-covers.v1";

export function resolveCoverPreset(coverId: string | undefined): CoverPreset | null {
  if (!coverId) return null;
  return PAGE_COVER_PRESETS.find((p) => p.id === coverId) ?? null;
}

export function loadPageCovers(): Record<string, string> {
  if (!rendererUiStorage()) return {};
  try {
    const raw = rendererUiStorage()?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const validIds = new Set(PAGE_COVER_PRESETS.map((p) => p.id));
    const result: Record<string, string> = {};
    for (const [pageId, coverId] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof coverId === "string" && validIds.has(coverId)) {
        result[pageId] = coverId;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function savePageCovers(covers: Readonly<Record<string, string>>): void {
  if (!rendererUiStorage()) return;
  try {
    rendererUiStorage()?.setItem(STORAGE_KEY, JSON.stringify(covers));
  } catch {
    // Ignore storage quota errors
  }
}
