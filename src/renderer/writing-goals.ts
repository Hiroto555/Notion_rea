import { rendererUiStorage } from "../shared/renderer-ui-storage";
const STORAGE_KEY = "folio.writing-goals.v1";

export const WRITING_GOAL_PRESETS = [500, 1000, 2000, 3000, 5000] as const;

export interface WritingGoalProgress {
  target: number;
  current: number;
  percent: number;
  remaining: number;
  completed: boolean;
}

export function computeWritingGoalProgress(
  currentChars: number,
  targetChars: number,
): WritingGoalProgress {
  const safeTarget = Math.max(1, Math.floor(targetChars));
  const safeCurrent = Math.max(0, Math.floor(currentChars));
  const percent = Math.min(100, Math.round((safeCurrent / safeTarget) * 100));
  const remaining = Math.max(0, safeTarget - safeCurrent);
  return {
    target: safeTarget,
    current: safeCurrent,
    percent,
    remaining,
    completed: safeCurrent >= safeTarget,
  };
}

export function loadWritingGoals(): Record<string, number> {
  if (!rendererUiStorage()) return {};
  try {
    const raw = rendererUiStorage()?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        out[k] = Math.floor(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveWritingGoals(goals: Readonly<Record<string, number>>): void {
  if (!rendererUiStorage()) return;
  try {
    rendererUiStorage()?.setItem(STORAGE_KEY, JSON.stringify(goals));
  } catch {
    // ignore storage quota errors
  }
}
