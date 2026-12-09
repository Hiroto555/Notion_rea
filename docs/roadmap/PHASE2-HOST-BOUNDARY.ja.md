# Folio Phase 2 — 共通 UI とホスト境界

PR 1 は境界の分離のみ。Web エントリ、IndexedDB、Blob 入出力、Web 公開は含まない。

## デスクトップの契約

- デスクトップ入口だけが preload の `window.folio` を受け取り、共通 UI に [RootBindings](../../src/renderer/host-bindings.ts) を渡す。起動状態の確認に失敗した場合は、書き込み画面へ進まない。読み取り専用画面に書き込み API は渡さない。
- 既存の用途別 API、互換要求、ファイル入出力、未保存復旧は診断付きの `folio:request:diagnostic-v1`。保守パネルと同期競合アーカイブの救出だけが旧 `folio:request` を使う。読み取り専用画面・起動画面の原本救出は従来どおり診断付き。診断が壊れたり拒否されたりしても旧経路へ再送しない。
- 共有は独立した `folio:shared` のまま。チェックポイント観測はデスクトップ入口からのみ注入する。保守・同期競合救出のポートが無いと対応する操作を表示しない。

## Web でのワイヤ種別の扱い

[型付きポリシー](../../src/shared/web-request-policy.ts) はワイヤの全 discriminator を分類する。以下は実装済み機能の一覧ではない。Web で対応予定の種別も、明示的な実装が無い場合は `UNSUPPORTED_WEB_REQUEST` で拒否する。不正な要求・ホスト能力不足・キャンセル・送信後の結果不明は区別する。

| 扱い | Private Request の `type` |
| --- | --- |
| ローカル（PR 2）：起動・通常ページ | `startup:status` `load` `page:commit` `page:resolve` `save:commit` `save:resolve` `create` `update` `move` `duplicate` `trash` `restore` `setting` `search` `versions` `pageSource` `restoreVersion` `purgeTrash`（レコードに関わる経路は PR 3） |
| ローカル（PR 2）：未保存復旧 | `recovery:read` `recovery:write` `recovery:copy` |
| ローカル（PR 3）：DB・レコード | `database:commit` `database:resolve` `database:read` `database:load` `database:settings` `record:get` `record:read` `record:pageUpdate` `record:create` `record:trash` `record:restore` `record:duplicate` `record:patch` `record:reparent` |
| ローカル（PR 3）：構造変更 | `migration:preview` `migration:commit` `migration:resolve` `property:preview` `property:commit` `property:resolve` |
| Web 用に置換（PR 4）：File / Blob・リンク | `attachBytes` `attach` `attachmentInfo` `downloadAttachment` `openExternal` `import` `export` `exportWorkspaceMarkdown` `recover` `exportRecovery` `exportPendingJournal` |
| Web 用に置換（PR 4）：バックアップと容量 | `backup` `workspaceBackup:create` `workspaceBackup:choose` `workspaceBackup:restore` `workspaceBackup:release` `workspaceBackup:open` `storage:pressure`。パスや OS 再起動は返さず、保存・印刷・切替はブラウザで提供可能な結果を別途定義する。容量は推定または不明。 |
| 拒否：デスクトップ能力・保守 | `desktop:capabilities` `storage:readLimits` `storage:applyLimits` `storage:overview` `storage:archivePlan` `storage:orphanPlan` `storage:orphanMove` `storage:archiveMove` `storage:rawSalvage` `pageOrder:preview` `pageOrder:apply` |
| 拒否：同期・競合救出（Phase 2 の対象外） | `sync:status` `sync:connectionStatus` `sync:retentionStatus` `sync:connectionConfigure` `sync:connectionDisable` `sync:connectionResolve` `sync:transferInventory` `sync:transferPlan` `sync:transferRelease` `sync:transferResolve` `sync:run` `sync:restartStatus` `sync:restartRequest` `sync:restartCancel` `sync:conflict` `sync:conflictDecisionStatus` `sync:conflictPreview` `sync:conflictConfirm` `sync:conflictCancel` `sync:conflictCandidate` `sync:conflictExport` `recovery:list` `recovery:status` `recovery:export` `recovery:restore` |

共有は Phase 2 では全件拒否し、Web ホストに共有ポートを設けない。

| 分類 | SharedRuntimeRequest の `type`（全件未提供） |
| --- | --- |
| セッション・接続 | `admin` `join` `connect` `resume` `connections` `disconnect` `list` `open` `refresh` `closeDocument` |
| 添付・出力・コピー | `assetStage` `assetRead` `backupExport` `copyPreview` `copyCommit` `copyAbandon` `copyCatalog` |
| リソース・復旧 | `command` `resource` `resourceReconcile` `resourceRecover` `recoveryList` `recoveryRead` `resourceInvalidate` `resourceArchive` |
| 編集・履歴 | `parkDraft` `draft` `document` `editorDocument` `reconcile` `undo` `redo` `recover` `invalidate` `archive` |
