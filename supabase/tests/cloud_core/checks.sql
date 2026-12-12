set search_path = folio_private, public;

do $$
declare
  owner_a constant uuid := '00000000-0000-4000-8000-000000000001';
  owner_b constant uuid := '00000000-0000-4000-8000-000000000002';
  retry constant json := proposal(0, 'mac', 'same');
  pending constant json := proposal(0, 'mac', 'pending');
  original json;
  result json;
  client text;
begin
  assert current_setting('plpgsql.check_asserts') = 'on';
  foreach client in array array['anon', 'authenticated', 'service_role'] loop
    assert not has_schema_privilege(client, 'folio_private', 'usage');
    assert not has_function_privilege(client, 'store_operation(uuid,bigint,json,json)', 'execute');
    assert not exists (select from pg_class where relnamespace = 'folio_private'::regnamespace
      and relkind = 'r' and has_table_privilege(client, oid, 'select,insert,update,delete'));
  end loop;

  assert (select head = 3 from workspaces where workspace_id = 'notes');
  assert (select count(*) = 3 from receipts);
  assert (select count(*) = 2 from entities);
  assert (select version = 2 and value ->> 'title' = 'web' from entities where entity_id = 'edit');
  assert not exists (select from receipts where operation_id = 'discarded');
  assert not exists (select from changes where operation ->> 'operationId' = 'discarded');
  assert (store_operation(owner_a, 0, retry) ->> 'sequence') = '1';
  begin
    perform store_operation(owner_a, 3, proposal(3, 'mac', 'same'));
    raise exception 'accepted different request with same operation ID';
  exception when invalid_parameter_value then null;
  end;
  begin
    insert into receipts (workspace_id, epoch, owner_id, device_id, operation_id, request_sha256, conflict)
      values ('notes', 'e1', owner_a, 'mac', 'same', sha256('other'), '{}');
    raise exception 'accepted duplicate receipt';
  exception when unique_violation then null;
  end;

  -- Even a cached receipt must pass the ownership, epoch and device checks.
  begin
    perform store_operation(owner_b, 0, retry);
    raise exception 'cross-owner replay';
  exception when no_data_found then null;
  end;
  begin
    perform store_operation(owner_a, 3, replace(retry::text, 'e1', 'old')::json);
    raise exception 'wrong epoch';
  exception when no_data_found then null;
  end;
  begin
    perform store_operation(owner_a, 3, proposal(3, 'phone', 'new'));
    raise exception 'unknown device';
  exception when insufficient_privilege then null;
  end;
  update devices set revoked_at = now() where workspace_id = 'notes' and device_id = 'web';
  begin
    perform store_operation(owner_a, 2, proposal(2, 'web', 'edit'));
    raise exception 'revoked device replay';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into devices values ('notes', 'e1', owner_b, 'phone');
    raise exception 'cross-owner device';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into entities values ('notes', 'old', owner_a, 'pages', 'id', 1, '{}');
    raise exception 'wrong entity epoch';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into assets values ('notes', 'e1', owner_a, 'phone', gen_random_uuid(), 0, repeat('0', 64));
    raise exception 'asset without registered device';
  exception when foreign_key_violation then null;
  end;

  -- The second row fails after the head, receipt and change have been written.
  begin
    perform store_operation(owner_a, 3, '{
      "workspaceId":"notes","epoch":"e1","deviceId":"mac","operationId":"bad",
      "edits":[{"kind":"pages","id":"partial","value":{}},
               {"kind":"pages","id":"broken","value":false}]}');
    raise exception 'accepted invalid row';
  exception when check_violation then null;
  end;
  assert not exists (select from entities where entity_id = 'partial');
  assert not exists (select from receipts where operation_id = 'bad');
  assert (select count(*) = 3 from changes);
  assert (select head = 3 from workspaces where workspace_id = 'notes');

  original := store_operation(owner_a, 3, pending, '[{"sequence":1}]');
  assert original ->> 'status' = 'conflict' and (original -> 'proposal')::jsonb = pending::jsonb;
  assert (original -> 'concurrent')::jsonb = '[{"sequence":1}]'::jsonb;
  assert not exists (select from entities where entity_id = 'pending');
  result := store_operation(owner_a, 3, '{
    "workspaceId":"notes","epoch":"e1","deviceId":"mac","operationId":"delete",
    "edits":[{"kind":"pages","id":"edit","value":null},
             {"kind":"pageMetadata","id":"same","value":{"pageId":"same"}}]}');
  assert result ->> 'sequence' = '4';
  assert (select version = 3 and json_typeof(value) = 'null' from entities where entity_id = 'edit');
  assert (select count(*) = 2 from entities where entity_id = 'same');
  assert store_operation(owner_a, 3, pending)::text = original::text;
  assert (select head = 0 from workspaces where workspace_id = 'other');
  assert (select head = 4 from workspaces where workspace_id = 'notes');
  assert (select array_agg(sequence order by sequence) = array[1,2,3,4]::bigint[] from changes);
  assert (select count(*) = 5 and count(sequence) = 4 from receipts);
end;
$$;
