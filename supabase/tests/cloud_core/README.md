# Phase 3.4a｜Postgres 保存境界の検証

リポジトリ直下で Docker と Bash だけを使う。初回は `postgres:17-alpine` の取得が必要。

```sh
bash supabase/tests/cloud_core/run.sh
```

ネットワークなし・ポート非公開・データ領域が tmpfs の使い捨てコンテナに、外部キー用の `auth.users(id)` と権限確認用のロールだけを用意する。実 DB や認証情報は使わない。成功時は `cloud_core: PASS`、失敗時は非ゼロで終了しコンテナを破棄する。

各競合で2本の psql を使い、先行側が `pg_blocking_pids` で後続の待機を確認してから確定または取り消す。アドバイザリロックは試験の開始合図だけで、後続側は取得しない。

| 先行側 | 後続側の期待値 |
| --- | --- |
| 同じ操作を確定 | 同じ結果を返し、変更は1件 |
| 別端末が同じ head から確定 | 古い判定を拒否（SQLSTATE `40001`） |
| 保存後にトランザクションを rollback | 取り消した番号を使って確定 |

さらに複数行の途中失敗、所有者・世代・端末違い、失効後の再送、ID の内容違い、競合結果の固定、削除印、連番と権限を検査する。

## 後続のサーバー実装との境界

- `folio_private` は Data API に公開しない。通常版からは呼ばない。所有者 UUID は認証済みの主体からサーバーが渡す。端末に DB 権限を付与しない。
- `store_operation(owner, expected_head, operation, concurrent)` はサーバーで検証・正規化済みの操作 JSON を受け取る。指紋は受け取った UTF-8 バイト列の SHA-256。再送時も同じ正規 JSON を使う。SQL は差分や参照の妥当性を判定しない。
- `expected_head` は判定に使った最新位置で、提案の `baseHead` とは別。`40001` なら読み直して再判定する。`concurrent` は適用時に SQL NULL、競合時に判定側が固定した並行変更の配列。再送時は再判定より保存済み結果を優先する。
- 1 workspace につき現行 epoch は1つ。初期化・世代更新、認証、HTTP、Storage の実体検証と配信は対象外。GUI／ブラウザ実機・実 Supabase は **NOT_RUN**。
