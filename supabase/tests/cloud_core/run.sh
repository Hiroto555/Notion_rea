#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

pg=$(docker run --rm -d --network none --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine \
  -c listen_addresses=localhost -c statement_timeout=15000 -c plpgsql.check_asserts=on)
trap 'docker rm -f "$pg" >/dev/null' EXIT
for i in {1..60}; do
  # The entrypoint's temporary bootstrap server only listens on a Unix socket.
  if docker exec "$pg" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  if [[ $i == 60 ]]; then echo "Postgres did not start" >&2; exit 1; fi
  sleep 0.5
done
sql() {
  docker exec -i "$pg" psql -XqAt -U postgres -v ON_ERROR_STOP=1 "$@" >/dev/null
}

sql <<'SQL'
create role anon;
create role authenticated;
create role service_role;
create schema auth;
create table auth.users (id uuid primary key);
SQL
sql -1 -f - < ../../migrations/20261212040000_cloud_core.sql
sql < fixtures.sql

race() {
  local head=$1 first=$2 finish=$3 device=$4 second=$5 expected=$6
  echo "head $head: mac/$first ($finish) vs $device/$second ($expected)"
  sql <<SQL &
begin;
select attempt($head, 'mac', '$first', 'applied');
select pg_advisory_xact_lock(42);
select wait_until_blocked();
$finish;
SQL
  local writer=$!
  sql <<SQL
select wait_for_writer();
select attempt($head, '$device', '$second', '$expected');
SQL
  wait "$writer"
}

race 0 same commit mac same applied
race 1 edit commit web edit stale
race 2 discarded rollback web edit applied
sql < checks.sql
echo "cloud_core: PASS"
