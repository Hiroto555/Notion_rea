export interface PaletteCommand {
  id: string;
  label: string;
  description: string;
  shortcut?: string;
  keywords: string[];
  disabled?: boolean;
}

export function filterPaletteCommands(
  commands: readonly PaletteCommand[],
  rawQuery: string,
  limit = 6,
): PaletteCommand[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const scored: Array<{ command: PaletteCommand; score: number }> = [];
  for (const command of commands) {
    if (command.disabled) continue;
    const label = command.label.toLowerCase();
    const description = command.description.toLowerCase();
    const keywords = command.keywords.map((k) => k.toLowerCase());
    const haystack = [label, description, ...keywords].join(" ");
    if (!tokens.every((token) => haystack.includes(token))) continue;
    let score = 0;
    if (label === query) score += 100;
    else if (label.startsWith(query)) score += 60;
    else if (label.includes(query)) score += 40;
    if (keywords.some((k) => k === query)) score += 50;
    else if (keywords.some((k) => k.startsWith(query))) score += 30;
    scored.push({ command, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.command);
}

export function clampPaletteIndex(index: number, totalItems: number): number {
  if (totalItems <= 0) return 0;
  return Math.max(0, Math.min(index, totalItems - 1));
}
