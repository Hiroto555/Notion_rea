insert into auth.users values
  ('00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000002');
insert into folio_private.workspaces (workspace_id, epoch, owner_id)
  values ('notes', 'e1', '00000000-0000-4000-8000-000000000001'),
         ('other', 'e1', '00000000-0000-4000-8000-000000000002');
insert into folio_private.devices (workspace_id, epoch, owner_id, device_id)
  select workspace_id, epoch, owner_id, device
  from folio_private.workspaces cross join (values ('mac'), ('web')) as clients(device);

create function proposal(base bigint, device text, id text) returns json language sql as $$
  select json_build_object(
    'workspaceId', 'notes', 'epoch', 'e1', 'deviceId', device, 'operationId', id,
    'baseHead', base, 'edits', json_build_array(json_build_object(
      'kind', 'pages', 'id', id, 'baseVersion', case when base = 2 and id = 'edit' then 1 else 0 end,
      'value', json_build_object('id', id, 'title', device))));
$$;

create function attempt(base bigint, device text, id text, expected text)
returns void language plpgsql as $$
declare
  result json;
begin
  result := folio_private.store_operation(
    '00000000-0000-4000-8000-000000000001', base, proposal(base, device, id));
  assert expected = 'applied';
  assert result::jsonb = jsonb_build_object('status', 'applied', 'sequence', base + 1);
exception when serialization_failure then
  if expected <> 'stale' then raise; end if;
end;
$$;

-- The marker is only a readiness signal. The second session does not try to
-- acquire it. The first must observe an actual lock waiter before finishing.
create function wait_for_writer() returns void language plpgsql as $$
begin
  while not exists (select from pg_locks where locktype = 'advisory' and objid = 42 and granted) loop
    perform pg_sleep(0.01);
  end loop;
end;
$$;

create function wait_until_blocked() returns void language plpgsql as $$
begin
  while not exists (select from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) loop
    perform pg_sleep(0.01);
  end loop;
end;
$$;
