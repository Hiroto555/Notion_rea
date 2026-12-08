import type { Property } from "../shared/types";

export interface FormulaPreset {
  id: string;
  label: string;
  name: string;
  expression: string;
}

/**
 * Generate contextual Formula presets tailored to the database's actual columns.
 */
export function suggestFormulaPresets(
  properties: readonly Property[],
): FormulaPreset[] {
  const presets: FormulaPreset[] = [];
  const numbers = properties.filter((p) => p.type === "number");
  const dates = properties.filter((p) => p.type === "date");
  const checkboxes = properties.filter((p) => p.type === "checkbox");

  if (numbers.length >= 2) {
    const a = numbers[0].name;
    const b = numbers[1].name;
    presets.push({
      id: "num-product",
      label: `${a} × ${b}`,
      name: "小計",
      expression: `prop("${a}") * prop("${b}")`,
    });
    presets.push({
      id: "num-sum",
      label: `${a} + ${b}`,
      name: "合計",
      expression: `prop("${a}") + prop("${b}")`,
    });
  }
  if (numbers.length >= 1) {
    const a = numbers[0].name;
    presets.push({
      id: "num-tax",
      label: `${a} 税込(+10%)`,
      name: `${a}(税込)`,
      expression: `round(prop("${a}") * 1.1)`,
    });
  }
  if (dates.length >= 1) {
    const d = dates[0].name;
    presets.push({
      id: "date-remaining",
      label: `${d} までの残日数`,
      name: "残日数",
      expression: `daysBetween(today(), prop("${d}"))`,
    });
  }
  if (checkboxes.length >= 1) {
    const c = checkboxes[0].name;
    presets.push({
      id: "check-status",
      label: `${c} の進捗ラベル`,
      name: "進捗",
      expression: `if(prop("${c}"), "完了", "進行中")`,
    });
  }
  presets.push({
    id: "title-len",
    label: "タイトル文字数",
    name: "文字数",
    expression: 'length(prop("title"))',
  });
  return presets;
}
