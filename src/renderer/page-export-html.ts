function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Build a clean, self-contained, print-ready HTML5 document with Notion-like
 * typography and `@media print` styling.
 */
export function buildPrintReadyHtml(title: string, bodyHtml: string): string {
  const safeTitle = escapeHtml(title || "無題");
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic UI", "Segoe UI", sans-serif;
    color: #1f2328;
    background: #ffffff;
    max-width: 780px;
    margin: 48px auto;
    padding: 0 24px 64px;
    line-height: 1.75;
    font-size: 15px;
  }
  h1.doc-title { font-size: 2rem; font-weight: 700; margin: 0 0 24px; line-height: 1.25; border-bottom: 1px solid #e5e7eb; padding-bottom: 12px; }
  h1, h2, h3 { margin-top: 1.6em; line-height: 1.35; }
  blockquote { border-left: 3px solid #cbd5e1; margin: 12px 0; padding: 4px 14px; color: #475569; }
  pre { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 14px; overflow-x: auto; font-size: 13px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
  table { border-collapse: collapse; width: 100%; margin: 14px 0; }
  th, td { border: 1px solid #d1d5db; padding: 6px 10px; text-align: left; }
  th { background: #f8fafc; }
  ul[data-type="taskList"] { list-style: none; padding-left: 0; }
  li[data-type="taskItem"] { display: flex; align-items: baseline; gap: .5em; }
  li[data-type="taskItem"] > div { min-width: 0; }
  li[data-type="taskItem"] > div > p:first-child { margin-top: 0; }
  @media print {
    body { margin: 0; max-width: none; padding: 12mm; font-size: 11pt; }
    pre, blockquote, table { break-inside: avoid; }
  }
</style>
</head>
<body>
<h1 class="doc-title">${safeTitle}</h1>
<article>${bodyHtml}</article>
</body>
</html>`;
}
