import { rendererUiStorage } from "../shared/renderer-ui-storage";
export type PageFontStyle = "sans" | "serif" | "mono";

export interface ReadingPreferences {
  font: PageFontStyle;
  smallText: boolean;
  focusMode: boolean;
}

export const DEFAULT_READING_PREFERENCES: ReadingPreferences = {
  font: "sans",
  smallText: false,
  focusMode: false,
};

const STORAGE_KEY = "folio.reading-preferences.v1";

export function isPageFontStyle(value: unknown): value is PageFontStyle {
  return value === "sans" || value === "serif" || value === "mono";
}

export function parseReadingPreferences(raw: string | null | undefined): ReadingPreferences {
  if (!raw) return { ...DEFAULT_READING_PREFERENCES };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      font: isPageFontStyle(parsed.font) ? parsed.font : DEFAULT_READING_PREFERENCES.font,
      smallText: parsed.smallText === true,
      focusMode: parsed.focusMode === true,
    };
  } catch {
    return { ...DEFAULT_READING_PREFERENCES };
  }
}

export function loadReadingPreferences(): ReadingPreferences {
  if (!rendererUiStorage()) return { ...DEFAULT_READING_PREFERENCES };
  try {
    return parseReadingPreferences(rendererUiStorage()?.getItem(STORAGE_KEY));
  } catch {
    return { ...DEFAULT_READING_PREFERENCES };
  }
}

export function saveReadingPreferences(prefs: ReadingPreferences): void {
  if (!rendererUiStorage()) return;
  try {
    rendererUiStorage()?.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}
