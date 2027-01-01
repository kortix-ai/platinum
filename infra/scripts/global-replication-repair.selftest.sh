#!/usr/bin/env bash
# Self-test for global-replication-repair.sh, on one throwaway Postgres 18 in Docker (host network, its own port).
# A "home" database publishes three tables as pt_global and a "region" database subscribes to them. Then the slot is
# dropped while the subscription stays enabled (the 2026-12-10 shape: the apply worker fails at every start), and
# rows are inserted, updated and deleted while it is gone. Passes when:
#   1 a region table missing a home column stops the preflight, and nothing changes;
#   2 the preflight (no --yes) changes nothing and leaves no conninfo behind;
#   3 a repair that fails after the detach drops its slot and keeps the conninfo, and a preflight then keeps it too;
#   4 the rerun brings the region to the home's exact rows (inserts, updates and deletes made while the slot was gone);
#   5 new writes stream again;
#   6 the new slot and the subscription are failover = true, and no conninfo is left on disk.
# Needs docker, psql, python3, flock. Usage: bash infra/scripts/global-replication-repair.selftest.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PORT=${PORT:-55431}; NAME=pt-repl-selftest-$$; T=$(mktemp -d)
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then echo "port $PORT is taken: PORT=<free port> bash $0"; exit 2; fi
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$T"; }
trap cleanup EXIT
fail() { echo "FAIL: $*"; exit 1; }
docker run -d --rm --name "$NAME" --network host -e POSTGRES_PASSWORD=selftest postgres:18 \
  -c port="$PORT" -c wal_level=logical >/dev/null
U="postgres://postgres:selftest@127.0.0.1:$PORT"
q() { psql "$U/$1" -XAtq -v ON_ERROR_STOP=1 -c "$2"; }
for _ in $(seq 1 120); do q postgres 'select 1' >/dev/null 2>&1 && break; sleep 0.5; done
q postgres 'create database home'; q postgres 'create database region'
SCHEMA='create table a (id int primary key, v text);
        create table b (id int primary key, v text);
        create table c (id int primary key, a_id int references a(id), v text);'
q home "$SCHEMA"; q region "$SCHEMA"
q home "insert into a values (1, 'x'); insert into b values (1, 'y'), (2, 'deleted while the slot was gone'); insert into c values (1, 1, 'z')"
q home 'create publication pt_global for table a, b, c'
# Same cluster: CREATE SUBSCRIPTION cannot create its own slot here (it would wait on itself), so make it first.
q home "select pg_create_logical_replication_slot('pt_repl_selftest', 'pgoutput')" >/dev/null
q region "create subscription pt_repl_selftest connection 'host=127.0.0.1 port=$PORT dbname=home user=postgres password=selftest' publication pt_global with (create_slot = false, slot_name = 'pt_repl_selftest')"
wait_for() { for _ in $(seq 1 60); do [ "$(q region "$1")" = "$2" ] && return 0; sleep 0.5; done; fail "$3: $(q region "$1") != $2"; }
wait_for 'select count(*) from b' 2 'initial copy'

# The loss: the slot disappears under an enabled subscription, then the home keeps changing.
q region 'alter subscription pt_repl_selftest disable'
for _ in $(seq 1 60); do [ "$(q home "select active from pg_replication_slots where slot_name = 'pt_repl_selftest'")" = f ] && break; sleep 0.5; done
q home "select pg_drop_replication_slot('pt_repl_selftest')" >/dev/null
q region 'alter subscription pt_repl_selftest enable'
q home "insert into a values (2, 'written while the slot was gone'); update b set v = 'y2' where id = 1; delete from b where id = 2; insert into c values (2, 2, 'gone too')"
sleep 2
[ "$(q region 'select count(*) from a')" = 1 ] || fail 'a row reached the region with no slot'
SNAP_HOME="select (select string_agg(id||':'||v, ',' order by id) from a)||'/'||(select string_agg(id||':'||v, ',' order by id) from b)||'/'||(select string_agg(id||':'||a_id||':'||v, ',' order by id) from c)"

printf 'PT_MIGRATE_DATABASE_URL="%s/region?sslmode=disable&application_name=repair"\n' "$U" > "$T/env"
run() { PT_REPL_ENV="$T/env" PT_REPL_SSLMODE=disable PT_REPL_MIN_TABLES=3 PT_REPL_SUBSCRIPTION=pt_repl_selftest \
        PT_REPL_WORKDIR="$T/work" bash "$HERE/global-replication-repair.sh" "$@"; }
subs() { q region "select count(*) from pg_subscription where subname = 'pt_repl_selftest'"; }
slots() { q home "select count(*) from pg_replication_slots where slot_name = 'pt_repl_selftest'"; }

echo '== 1 a region table without a home column stops the preflight'
q home 'alter table b add column note text'
if run --yes; then fail 'the repair ran against a region table missing a home column'; fi
[ "$(subs)" = 1 ] && [ "$(slots)" = 0 ] || fail 'the refused preflight changed something'
q region 'alter table b add column note text'

echo '== 2 the preflight changes nothing'
run
[ "$(subs)" = 1 ] || fail 'preflight dropped the subscription'
[ "$(slots)" = 0 ] || fail 'preflight created a slot'
[ ! -e "$T/work/subconn" ] || fail 'preflight left the saved conninfo behind'

echo '== 3 a repair that fails after the detach, then a preflight'
q region "create function refuse() returns trigger language plpgsql as \$\$ begin raise exception 'refused by the selftest'; end \$\$;
          create trigger refuse before insert on c for each row execute function refuse();
          alter table c enable always trigger refuse"
if run --yes; then fail 'the repair succeeded through a refusing trigger'; fi
[ "$(subs)" = 0 ] || fail 'the subscription should be detached after a failed load'
[ "$(slots)" = 0 ] || fail 'the failed run left its slot on the home database'
[ -s "$T/work/subconn" ] || fail 'the failed run lost the conninfo a rerun needs'
run
[ -s "$T/work/subconn" ] || fail 'a preflight after the abort deleted the saved conninfo'
q region 'drop trigger refuse on c'

echo '== 4 the rerun repairs'
run --yes
[ "$(q region "$SNAP_HOME")" = "$(q home "$SNAP_HOME")" ] || fail "region $(q region "$SNAP_HOME") != home $(q home "$SNAP_HOME")"

echo '== 5 new writes stream'
q home "insert into a values (3, 'after the repair'); delete from c where id = 1"
wait_for "$SNAP_HOME" "$(q home "$SNAP_HOME")" 'writes after the repair'

echo '== 6 failover slot, nothing left on disk'
[ "$(q home "select failover from pg_replication_slots where slot_name = 'pt_repl_selftest'")" = t ] || fail 'slot is not failover'
[ "$(q region "select subfailover from pg_subscription where subname = 'pt_repl_selftest'")" = t ] || fail 'subscription is not failover'
[ ! -e "$T/work/subconn" ] || fail 'the saved conninfo outlived the repair'
left=$(find "$T/work" -type f ! -name lock | tr '\n' ' '); [ -z "$left" ] || fail "files left in the work directory: $left"
echo 'PASS: mismatch refused; preflight read-only; abort keeps the conninfo; gap inserts, updates and deletes copied; streaming resumed; failover = true'
