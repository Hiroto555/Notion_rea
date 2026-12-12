-- Server-only storage. Do not expose this schema through the Data API.
create schema folio_private;
revoke all on schema folio_private from public, anon, authenticated, service_role;

create domain folio_private.cloud_id as text collate "C"
  check (char_length(value) between 1 and 500 and value <> '__proto__');

-- One live epoch per workspace. Old devices cannot follow an epoch change.
create table folio_private.workspaces (
  workspace_id folio_private.cloud_id primary key,
  epoch folio_private.cloud_id not null,
  owner_id uuid not null references auth.users (id),
  head bigint not null default 0 check (head between 0 and 9007199254740991),
  unique (workspace_id, epoch, owner_id)
);

create table folio_private.devices (
  workspace_id folio_private.cloud_id not null,
  epoch folio_private.cloud_id not null,
  owner_id uuid not null,
  device_id folio_private.cloud_id not null,
  revoked_at timestamptz,
  primary key (workspace_id, epoch, owner_id, device_id),
  foreign key (workspace_id, epoch, owner_id) references folio_private.workspaces
    (workspace_id, epoch, owner_id)
);

-- JSON preserves the canonical row bytes. JSON null is a versioned tombstone.
create table folio_private.entities (
  workspace_id folio_private.cloud_id not null,
  epoch folio_private.cloud_id not null,
  owner_id uuid not null,
  kind text not null check (kind in
    ('pages', 'databases', 'members', 'versions', 'assets', 'pageMetadata', 'syncedBlocks')),
  entity_id folio_private.cloud_id not null,
  version bigint not null check (version between 1 and 9007199254740991),
  value json not null check (octet_length(value::text) <= 4194304 and
    (json_typeof(value) = 'object' or (json_typeof(value) = 'null' and version > 1))),
  primary key (workspace_id, epoch, kind, entity_id),
  foreign key (workspace_id, epoch, owner_id) references folio_private.workspaces
    (workspace_id, epoch, owner_id)
);

-- A conflict is durable but never consumes a sequence number.
create table folio_private.receipts (
  workspace_id folio_private.cloud_id not null,
  epoch folio_private.cloud_id not null,
  owner_id uuid not null,
  device_id folio_private.cloud_id not null,
  operation_id folio_private.cloud_id not null,
  request_sha256 bytea not null check (octet_length(request_sha256) = 32),
  sequence bigint check (sequence > 0),
  conflict json,
  check ((sequence is null) <> (conflict is null)),
  primary key (workspace_id, epoch, device_id, operation_id),
  unique (workspace_id, epoch, owner_id, sequence),
  foreign key (workspace_id, epoch, owner_id, device_id) references folio_private.devices
    (workspace_id, epoch, owner_id, device_id)
);

create table folio_private.changes (
  workspace_id folio_private.cloud_id not null,
  epoch folio_private.cloud_id not null,
  owner_id uuid not null,
  sequence bigint not null,
  operation json not null,
  primary key (workspace_id, epoch, sequence),
  foreign key (workspace_id, epoch, owner_id, sequence) references folio_private.receipts
    (workspace_id, epoch, owner_id, sequence)
);

-- Storage inventory, distinct from the synced 'assets' metadata entities.
create table folio_private.assets (
  workspace_id folio_private.cloud_id not null,
  epoch folio_private.cloud_id not null,
  owner_id uuid not null,
  device_id folio_private.cloud_id not null,
  asset_id uuid not null,
  size_bytes integer not null check (size_bytes between 0 and 20000000),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz,
  primary key (workspace_id, epoch, asset_id),
  foreign key (workspace_id, epoch, owner_id, device_id) references folio_private.devices
    (workspace_id, epoch, owner_id, device_id)
);

-- The trusted caller validates and canonicalizes the operation and decides
-- the outcome at p_expected_head (not necessarily the proposal's baseHead).
-- SQL NULL = apply; a frozen array of concurrent changes = record conflict.
create function folio_private.store_operation(
  p_owner_id uuid, p_expected_head bigint, p_operation json, p_concurrent json default null
) returns json
language plpgsql security invoker
set search_path = pg_catalog, folio_private, pg_temp
as $$
declare
  ws cloud_id := p_operation ->> 'workspaceId';
  generation cloud_id := p_operation ->> 'epoch';
  device cloud_id := p_operation ->> 'deviceId';
  op_id cloud_id := p_operation ->> 'operationId';
  fingerprint bytea := sha256(convert_to(p_operation::text, 'UTF8'));
  current_head bigint;
  receipt receipts%rowtype;
begin
  select head into strict current_head from workspaces
    where workspace_id = ws and epoch = generation and owner_id = p_owner_id
    for update;
  perform 1 from devices
    where workspace_id = ws and epoch = generation and owner_id = p_owner_id
      and device_id = device and revoked_at is null
    for share;
  if not found then
    raise exception 'Unknown or revoked device' using errcode = '42501';
  end if;

  select * into receipt from receipts
    where workspace_id = ws and epoch = generation and device_id = device and operation_id = op_id;
  if found then
    if receipt.request_sha256 <> fingerprint then
      raise exception 'Operation ID reused with different content' using errcode = '22023';
    end if;
  else
    if current_head is distinct from p_expected_head then
      raise exception 'Workspace head changed; recompute decision' using errcode = '40001';
    end if;
    if coalesce(json_array_length(p_operation -> 'edits'), 0) = 0 then
      raise exception 'Empty operation' using errcode = '22023';
    end if;

    if p_concurrent is null then
      update workspaces set head = head + 1
        where workspace_id = ws returning head into receipt.sequence;
    else
      if json_typeof(p_concurrent) <> 'array' then
        raise exception 'Expected concurrent changes' using errcode = '22023';
      end if;
      receipt.conflict := json_build_object(
        'status', 'conflict', 'proposal', p_operation, 'concurrent', p_concurrent);
    end if;

    insert into receipts (workspace_id, epoch, owner_id, device_id, operation_id,
                          request_sha256, sequence, conflict)
      values (ws, generation, p_owner_id, device, op_id, fingerprint, receipt.sequence, receipt.conflict);

    if receipt.sequence is not null then
      insert into changes (workspace_id, epoch, owner_id, sequence, operation)
        values (ws, generation, p_owner_id, receipt.sequence, p_operation);
      insert into entities (workspace_id, epoch, owner_id, kind, entity_id, version, value)
        select ws, generation, p_owner_id, edit ->> 'kind', edit ->> 'id',
               coalesce(previous.version, 0) + 1, edit -> 'value'
        from json_array_elements(p_operation -> 'edits') as edit
        left join entities previous on previous.workspace_id = ws and previous.epoch = generation
          and previous.kind = edit ->> 'kind' and previous.entity_id = edit ->> 'id'
        on conflict (workspace_id, epoch, kind, entity_id) do update
          set version = excluded.version, value = excluded.value;
    end if;
  end if;

  return coalesce(receipt.conflict, json_build_object('status', 'applied', 'sequence', receipt.sequence));
end;
$$;

revoke all on all tables in schema folio_private from public, anon, authenticated, service_role;
revoke all on all functions in schema folio_private from public, anon, authenticated, service_role;
