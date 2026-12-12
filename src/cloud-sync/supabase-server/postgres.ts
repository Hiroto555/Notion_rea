import type { Device } from "../auth/devices";
import { CLOUD_FORMAT } from "../contract";
import { validateCloudState, type CloudEntity, type CloudChange } from "../diff";
import type { CloudReceipt } from "../memory";
import type { Attachment } from "../transfers/transfer";
import { reject } from "./boundary";

// Server-only parameterized query, with pg's default JSON decoding and int8 strings.
// Each statement runs in its own transaction; never expose folio_private via PostgREST.
export type Query = <Row>(sql: string, params: unknown[]) => Promise<{ rows: Row[] }>;

export class PrivateWorkspace {
  readonly scope;
  private readonly keys;

  constructor(private readonly query: Query, readonly device: Device) {
    const { workspaceId, epoch, userId } = device;
    this.scope = { workspaceId, epoch };
    this.keys = [workspaceId, epoch, userId];
  }

  async head() {
    const { rows: [row] } = await this.query<{ epoch: string; active: boolean; head: string }>(
      `select w.epoch, w.head, exists (
         select from folio_private.devices d
         where d.workspace_id = w.workspace_id and d.epoch = w.epoch and d.owner_id = w.owner_id
           and d.device_id = $3 and d.revoked_at is null
       ) as active from folio_private.workspaces w where w.workspace_id = $1 and w.owner_id = $2`,
      [this.device.workspaceId, this.device.userId, this.device.deviceId]);
    if (!row) reject("forbidden");
    if (row.epoch !== this.device.epoch) reject("epoch_mismatch");
    if (!row.active) reject("device_revoked");
    return Number(row.head);
  }

  async snapshot() {
    // One statement pins the head and rows to the same MVCC snapshot, even at head zero.
    const { rows } = await this.query<{ head: string; kind: CloudEntity["kind"] | null; id: string;
      version: string; value: CloudEntity["value"] }>(
      `select w.head, e.kind, e.entity_id as id, e.version, e.value
       from folio_private.workspaces w left join folio_private.entities e using (workspace_id, epoch, owner_id)
       where w.workspace_id = $1 and w.epoch = $2 and w.owner_id = $3 order by e.kind, e.entity_id`, this.keys);
    if (!rows.length) reject("forbidden");
    return validateCloudState({ ...this.scope, format: CLOUD_FORMAT, head: Number(rows[0].head),
      entities: rows.flatMap(({ kind, id, version, value }) => kind === null ? [] :
        [{ kind, id, version: Number(version), value }]) });
  }

  async changes(after: number, head: number, limit: number): Promise<CloudChange[]> {
    const { rows } = await this.query<{ sequence: string; operation: CloudChange["operation"] }>(
      `select sequence, operation from folio_private.changes
       where workspace_id = $1 and epoch = $2 and owner_id = $3 and sequence > $4 and sequence <= $5
       order by sequence limit $6`, [...this.keys, after, head, limit]);
    if (rows.length !== Math.min(head - after, limit)) reject("retryable");
    return rows.map(({ sequence, operation }, i) => {
      if (Number(sequence) !== after + i + 1 || operation.workspaceId !== this.scope.workspaceId ||
          operation.epoch !== this.scope.epoch) reject("retryable");
      return { sequence: Number(sequence), operation };
    });
  }

  async receipt(operationId: string, fingerprint?: string): Promise<CloudReceipt | undefined> {
    const { rows: [row] } = await this.query<{ hash: string; sequence: string | null; conflict: CloudReceipt }>(
      `select encode(request_sha256, 'hex') as hash, sequence, conflict from folio_private.receipts
       where workspace_id = $1 and epoch = $2 and owner_id = $3 and device_id = $4 and operation_id = $5`,
      [...this.keys, this.device.deviceId, operationId]);
    if (!row) return;
    if (fingerprint && row.hash !== fingerprint) reject("operation_id_reused");
    return row.sequence === null ? row.conflict : { status: "applied", sequence: Number(row.sequence) };
  }

  async store(head: number, canonicalOperation: string, concurrent: CloudChange[] | null) {
    try {
      const { rows: [row] } = await this.query<{ receipt: CloudReceipt }>(
        "select folio_private.store_operation($1, $2, $3::json, $4::json) as receipt",
        [this.device.userId, head, canonicalOperation, concurrent && JSON.stringify(concurrent)]);
      return row.receipt;
    } catch (error) {
      switch ((error as { code?: string })?.code) {
        case "40001": return null;
        case "42501": reject("device_revoked");
        case "22023": reject("operation_id_reused");
        default: throw error;
      }
    }
  }

  async verified(asset: Attachment) {
    const { rows: [row] } = await this.query<{ size_bytes: number; sha256: string; verified: boolean }>(
      `select size_bytes, sha256, verified_at is not null as verified from folio_private.assets
       where workspace_id = $1 and epoch = $2 and owner_id = $3 and asset_id = $4`, [...this.keys, asset.id]);
    if (row && (row.size_bytes !== asset.size || row.sha256 !== asset.sha256)) reject("invalid_request");
    return row?.verified === true;
  }

  async publish(asset: Attachment, deadline: number) {
    // Serialize publication with device revocation. A lost ACK never replaces a verified object.
    await this.query(
      `insert into folio_private.assets (workspace_id, epoch, owner_id, device_id, asset_id, size_bytes, sha256, verified_at)
       select workspace_id, epoch, owner_id, device_id, $5, $6, $7, clock_timestamp()
       from folio_private.devices
       where workspace_id = $1 and epoch = $2 and owner_id = $3 and device_id = $4
         and revoked_at is null and clock_timestamp() < to_timestamp($8 / 1000.0)
       for share
       on conflict (workspace_id, epoch, asset_id) do update set verified_at = excluded.verified_at
       where assets.verified_at is null and assets.device_id = excluded.device_id
         and assets.owner_id = excluded.owner_id and assets.size_bytes = excluded.size_bytes
         and assets.sha256 = excluded.sha256`,
      [...this.keys, this.device.deviceId, asset.id, asset.size, asset.sha256, deadline]);
    if (!await this.verified(asset)) {
      await this.head();
      reject("retryable");
    }
  }
}
