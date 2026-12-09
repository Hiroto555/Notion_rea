const keys = new Set([
  "folio.open-tabs.v1", "folio.page-tags.v1", "folio.page-comments.v1", "folio.page-locks.v1",
  "folio.reading-preferences.v1", "folio.page-covers.v1", "folio.writing-goals.v1", "folio.synced-blocks.v1",
]);
const databasePrefixes = ["folio.db-relations.v1:", "folio.db-formulas.v1:"];

export function isWebUiKey(key: string) {
  return key.length <= 600 && (keys.has(key) || databasePrefixes.some((prefix) => key.startsWith(prefix) && key.length > prefix.length));
}
