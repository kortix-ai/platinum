#!/usr/bin/env bash
# Rebuild global-table replication into a region (home publication pt_global -> this region's subscription)
# after the home database lost the region's logical slot. Run on the region's control plane as root:
#   sudo bash infra/scripts/global-replication-repair.sh          # preflight only: reads both ends, changes nothing
#   sudo bash infra/scripts/global-replication-repair.sh --yes    # repair
# Used once by hand on 2026-12-11 10:23-10:30Z for us-east (4.66 GB in 438 s, no read outage on us-east) after the
# 2026-12-10 15:05 resize of the home database dropped slot pt_us_east (docs/multi-region-db.md, "Replication is down").
# Steps:
#   1 preflight            subscription as observed (or left half-detached by an earlier run); the home database has
#                          no slot of that name; every published table exists here with the home's columns and the
#                          reload role can DELETE and INSERT it
#   2 detach subscription  DISABLE; SET (slot_name = NONE); DROP  (tables untouched)
#   3 slot + snapshot      CREATE_REPLICATION_SLOT <slot> LOGICAL pgoutput (SNAPSHOT 'export', FAILOVER true) -> L0
#   4 per table            export at the L0 snapshot to a file; load in ONE regional transaction (replica role,
#                          DELETE + COPY + count check); readers keep the old rows until that commit
#   5 subscription         CREATE SUBSCRIPTION with the original conninfo on the new slot (copy_data = false, failover = true)
#   6 verify               worker running, slot active, slot failover; otherwise exit 1
# The slot is a failover slot so the next PlanetScale failover or resize keeps it, provided the home cluster's
# parameters sync_replication_slots and hot_standby_feedback are on (alert global_replication_failover_unprotected).
# An abort after step 2 keeps the subscription's conninfo (0600) in the work directory, and a rerun picks it up.
# Never prints a credential. Log /var/tmp/pt_repl_repair.log. Self-test: infra/scripts/global-replication-repair.selftest.sh.
set -uo pipefail
umask 077
APPLY=0; [ "${1:-}" = "--yes" ] && APPLY=1
SUBNAME=${PT_REPL_SUBSCRIPTION:-pt_us_east}
case "$SUBNAME" in *[!a-z0-9_]*|"") echo "bad subscription name"; exit 2;; esac
W=${PT_REPL_WORKDIR:-/var/tmp/pt_repl_repair}; LOG=$W.log
mkdir -p "$W" || exit 1
[ -O "$W" ] || { echo "$W is not owned by $(id -un): refusing to keep credentials in it"; exit 1; }
chmod 700 "$W"
exec 9>"$W/lock"
flock -n 9 || { echo "another repair holds $W/lock"; exit 1; }
FIFO=$W/exp.fifo; OUT=$W/exp.out; EXP=""; WROTE_SUBCONN=0; DETACHED=0; SLOT_MADE=0
say() { echo "$(date -u +%FT%TZ) $*" | tee -a "$LOG"; }
stop_exporter() {
  exec 7>&- 2>/dev/null   # EOF: an idle exporter quits by itself
  for _ in $(seq 1 10); do { [ -n "$EXP" ] && kill -0 "$EXP" 2>/dev/null; } || break; sleep 0.5; done
  if [ -n "$EXP" ] && kill -0 "$EXP" 2>/dev/null; then kill -TERM "$EXP" 2>/dev/null; fi
  [ -n "$EXP" ] && wait "$EXP" 2>/dev/null
  EXP=""
}
# Rows, errors and the exporter go on any exit. The saved conninfo goes too unless the subscription is gone and a
# rerun needs it; it was read from the live subscription by this run (a rerun's own copy is never deleted early).
cleanup() {
  stop_exporter
  rm -f "$W/data" "$W/err" "$FIFO" "$OUT" "$W/tables"
  if [ "$WROTE_SUBCONN" = 1 ] && [ "$DETACHED" = 0 ]; then rm -f "$W/subconn"; fi
}
trap cleanup EXIT
trap 'say "interrupted"; exit 130' INT TERM HUP
die() { say "ABORT: $*"; exit 1; }

ENVF=${PT_REPL_ENV:-/etc/platinum/migrate.env}
# Read as data, never sourced: a URL may hold & or $.
PT_MIGRATE_DATABASE_URL=$(grep -m1 '^PT_MIGRATE_DATABASE_URL=' "$ENVF" 2>/dev/null | cut -d= -f2- | sed -E "s/^\"(.*)\"\$/\\1/; s/^'(.*)'\$/\\1/")
[ -n "$PT_MIGRATE_DATABASE_URL" ] || die "no PT_MIGRATE_DATABASE_URL in $ENVF"
export PT_MIGRATE_DATABASE_URL
SSLM=${PT_REPL_SSLMODE:-verify-full}   # local tests only: disable
ROOT=system; [ "$SSLM" = "disable" ] && ROOT=""
eval "$(python3 - <<'P'
import os, shlex, urllib.parse as u
p = u.urlparse(os.environ["PT_MIGRATE_DATABASE_URL"]); q = dict(u.parse_qsl(p.query))
for k, v in (("HOST", p.hostname or ""), ("PORT", str(p.port or 5432)), ("USER", u.unquote(p.username or "")),
             ("PASS", u.unquote(p.password or "")), ("DB", (p.path or "/postgres")[1:]), ("SSL", q.get("sslmode", "verify-full"))):
    print(f"export US_{k}={shlex.quote(v)}")
P
)"
unset PT_MIGRATE_DATABASE_URL
[ "$US_SSL" = "require" ] && US_SSL=verify-full
[ "$SSLM" = "disable" ] && US_SSL=disable
US_X=""; EU_X=""   # " -c transaction_timeout=0" once each side is known to be 17+ (an unknown setting refuses the login)
us() { PGHOST=$US_HOST PGPORT=$US_PORT PGUSER=$US_USER PGPASSWORD=$US_PASS PGDATABASE=$US_DB PGSSLMODE=$US_SSL PGSSLROOTCERT=$ROOT PGOPTIONS="-c statement_timeout=0 -c idle_in_transaction_session_timeout=0 -c lock_timeout=30s$US_X" psql -XAtq -F'|' -v ON_ERROR_STOP=1 "$@"; }

# ---- 1 preflight
SUB=$(us -c "select subenabled||'|'||coalesce(subslotname,'')||'|'||array_to_string(subpublications,',') from pg_subscription where subname='$SUBNAME'" 2>&1) || die "read subscription: $SUB"
if [ -n "$SUB" ]; then
  case "$SUB" in
    "true|$SUBNAME|pt_global"|"false|$SUBNAME|pt_global"|"t|$SUBNAME|pt_global"|"f|$SUBNAME|pt_global") ;;
    "false||pt_global"|"f||pt_global") say "subscription $SUBNAME is disabled with no slot: an earlier run stopped mid-detach; resuming" ;;
    *) die "subscription not as observed: $SUB" ;;
  esac
  SUBCONN=$(us -c "select subconninfo from pg_subscription where subname='$SUBNAME'") || die "read conninfo"
  printf '%s' "$SUBCONN" > "$W/subconn"; WROTE_SUBCONN=1
else
  [ -s "$W/subconn" ] || die "no subscription $SUBNAME and no saved conninfo in $W/subconn"
  SUBCONN=$(cat "$W/subconn"); DETACHED=1; say "subscription already dropped (rerun); using the saved conninfo"
fi
eval "$(printf '%s' "$SUBCONN" | python3 -c '
import sys, shlex
kv = dict(x.split("=",1) for x in shlex.split(sys.stdin.read()) if "=" in x)
m = {"host":"HOST","port":"PORT","user":"USER","password":"PASS","dbname":"DB"}
for k,v in kv.items():
    if k in m: print(f"export EU_{m[k]}={shlex.quote(v)}")
')"
eu() { PGHOST=$EU_HOST PGPORT=${EU_PORT:-5432} PGUSER=$EU_USER PGPASSWORD=$EU_PASS PGDATABASE=${EU_DB:-postgres} PGSSLMODE=$SSLM PGSSLROOTCERT=$ROOT PGOPTIONS="-c statement_timeout=0 -c idle_in_transaction_session_timeout=0$EU_X" psql -XAtq -F'|' -v ON_ERROR_STOP=1 "$@"; }
EUV=$(eu -c "show server_version_num") || die "read home version"; USV=$(us -c "show server_version_num") || die "read regional version"
[ "$EUV" -ge 170000 ] && EU_X=" -c transaction_timeout=0"
[ "$USV" -ge 170000 ] && US_X=" -c transaction_timeout=0"
SLOT=$(eu -c "select active from pg_replication_slots where slot_name='$SUBNAME'") || die "read home slots"
if [ -n "$SLOT" ]; then
  [ "$DETACHED" = 1 ] && die "an earlier repair left slot $SUBNAME on the home database (active=$SLOT), holding WAL there. Once it is inactive: select pg_drop_replication_slot('$SUBNAME'); then rerun"
  die "the home database still has slot $SUBNAME: this repair is for a LOST slot. A slot that exists but does not advance is an apply error: read this region's Postgres log, do not rebuild"
fi
FO_SLOT=""; FO_SUB=""
[ "$EUV" -ge 170000 ] && FO_SLOT=", FAILOVER true"
[ "$EUV" -ge 170000 ] && [ "$USV" -ge 170000 ] && FO_SUB=", failover = true"
say "home params: sync_replication_slots=$(eu -c "select coalesce(current_setting('sync_replication_slots', true),'n/a')") hot_standby_feedback=$(eu -c "show hot_standby_feedback") (both must be on for the new slot to survive the next failover)"
eu -c "select schemaname||'.'||tablename from pg_publication_tables where pubname='pt_global' order by 1" > "$W/tables" || die "read publication"
grep -qv '^public\.' "$W/tables" && die "pt_global publishes tables outside schema public: $(grep -v '^public\.' "$W/tables" | tr '\n' ' ')"
sed -i 's/^public\.//' "$W/tables"
NT=$(wc -l < "$W/tables"); [ "$NT" -ge "${PT_REPL_MIN_TABLES:-40}" ] || die "publication lists $NT tables"
# Every published table, before anything changes: it exists here with every home column, nothing here would refuse
# the home's rows (a NOT NULL column the home does not send, with no default), and the reload role can write it.
while read -r t <&3; do
  ok=$(us -c "select has_table_privilege(current_user, 'public.$t', 'DELETE') and has_table_privilege(current_user, 'public.$t', 'INSERT')" 2>"$W/err") \
    || die "public.$t is not readable here: $(head -c 200 "$W/err")"
  case "$ok" in t|true) ;; *) die "the reload role lacks DELETE/INSERT on public.$t" ;; esac
  hc=$(eu -c "select string_agg(attname, ',' order by attname) from pg_attribute where attrelid='public.$t'::regclass and attnum>0 and not attisdropped and attgenerated=''") \
    || die "read the home columns of $t"
  bad=$(us -c "select coalesce(string_agg('missing '||c, ', '), '') from unnest(string_to_array('$hc', ',')) c
               where not exists (select 1 from pg_attribute where attrelid='public.$t'::regclass and attname=c and not attisdropped)") \
    || die "read the regional columns of $t"
  [ -z "$bad" ] || die "public.$t here does not match the home table ($bad): run this region's migrations first"
  bad=$(us -c "select coalesce(string_agg(a.attname, ', '), '') from pg_attribute a
               where a.attrelid='public.$t'::regclass and a.attnum>0 and not a.attisdropped and a.attnotnull and a.attgenerated=''
                 and not a.atthasdef and a.attidentity='' and not (a.attname = any(string_to_array('$hc', ',')))") \
    || die "read the regional constraints of $t"
  [ -z "$bad" ] || die "public.$t here has NOT NULL columns the home does not send, with no default: $bad"
done 3< "$W/tables"
RR=$(us -c "begin; set local session_replication_role = replica; select current_setting('session_replication_role'); rollback;" | grep -c replica)
[ "$RR" -ge 1 ] || die "cannot set session_replication_role = replica"
say "preflight ok: subscription=${SUB:-dropped} tables=$NT home-lsn=$(eu -c 'select pg_current_wal_lsn()') failover-slot=${FO_SLOT:+yes}"
if [ "$APPLY" = 0 ]; then say "preflight only (no --yes): nothing changed"; exit 0; fi

# ---- 2 detach the subscription (keeps tables; never touches a remote slot)
if [ "$DETACHED" = 0 ]; then
  us -c "ALTER SUBSCRIPTION $SUBNAME DISABLE" || die "disable"
  DETACHED=1   # from here a rerun may need the saved conninfo
  us -c "ALTER SUBSCRIPTION $SUBNAME SET (slot_name = NONE)" || die "slot_name none"
  us -c "DROP SUBSCRIPTION $SUBNAME" || die "drop subscription"
  say "subscription $SUBNAME dropped (tables untouched)"
fi

# This run's slot, if it made one (preflight proved none existed and the lock keeps other runs out). Waits for the
# exporter to let go, then says loudly if the slot is still there: it keeps WAL on the home database with no limit.
drop_slot() {
  [ "$SLOT_MADE" = 1 ] || return 0
  stop_exporter
  for _ in $(seq 1 20); do
    n=$(eu -c "select count(*) from pg_replication_slots where slot_name='$SUBNAME'") || n=x
    [ "$n" = 0 ] && { say "dropped home slot $SUBNAME (abort cleanup)"; return 0; }
    # Its only consumer can be this run's exporter (the subscription is gone): end it, a walsender stuck waiting too.
    eu -c "select pg_terminate_backend(active_pid) from pg_replication_slots where slot_name='$SUBNAME' and active_pid is not null" >/dev/null 2>&1
    eu -c "select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name='$SUBNAME' and not active" >/dev/null 2>&1
    sleep 1
  done
  say "WARNING: slot $SUBNAME is still on the home database and keeps WAL there. Once inactive: select pg_drop_replication_slot('$SUBNAME')"
}
fail_after_detach() { drop_slot; die "$1"; }

# ---- 3 slot + exported snapshot (the exporter stays open, idle, until every table has imported it)
rm -f "$FIFO" "$OUT"; mkfifo "$FIFO"
( export PGHOST=$EU_HOST PGPORT=${EU_PORT:-5432} PGUSER=$EU_USER PGPASSWORD=$EU_PASS PGSSLMODE=$SSLM PGSSLROOTCERT=$ROOT \
    PGKEEPALIVES=1 PGKEEPALIVES_IDLE=20 PGOPTIONS="-c statement_timeout=0 -c idle_in_transaction_session_timeout=0$EU_X"
  exec stdbuf -oL psql -XAtq "dbname=${EU_DB:-postgres} replication=database" ) < "$FIFO" > "$OUT" 2>&1 &
EXP=$!
exec 7>"$FIFO"
SLOT_MADE=1   # from the moment the command is sent: an abort below drops whatever it left
echo "CREATE_REPLICATION_SLOT $SUBNAME LOGICAL pgoutput (SNAPSHOT 'export'$FO_SLOT);" >&7
WAIT_S=${PT_REPL_SLOT_WAIT_S:-300}
for _ in $(seq 1 $((WAIT_S * 2))); do grep -q '|' "$OUT" 2>/dev/null && break; kill -0 "$EXP" 2>/dev/null || break; sleep 0.5; done
LINE=$(grep '|' "$OUT" | head -1)
if [ -z "$LINE" ]; then
  say "exporter said: $(head -c 300 "$OUT")"
  say "slot creation waits for every write transaction open on the home database; oldest: $(eu -c "select string_agg(pid||' open '||date_trunc('second', now()-xact_start)||': '||left(regexp_replace(query, '\s+', ' ', 'g'), 80), ' | ') from (select * from pg_stat_activity where backend_xid is not null order by xact_start limit 3) x")"
  fail_after_detach "slot creation did not finish within ${WAIT_S}s (PT_REPL_SLOT_WAIT_S); rerun once those transactions end"
fi
L0=$(echo "$LINE" | cut -d'|' -f2); SNAP=$(echo "$LINE" | cut -d'|' -f3)
say "slot $SUBNAME created on the home database: consistent point $L0, snapshot $SNAP"

# ---- 4 per table: export at the snapshot, load in one transaction with a count check
T0=$(date +%s)
while read -r t <&3; do
  kill -0 "$EXP" 2>/dev/null || fail_after_detach "the snapshot exporter is gone before $t; rerun"
  cols=$(eu -c "select string_agg(quote_ident(attname), ',' order by attnum) from pg_attribute where attrelid='public.$t'::regclass and attnum>0 and not attisdropped and attgenerated=''") \
    || fail_after_detach "$t: read columns; rerun"
  s=$(date +%s)
  eu -c "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" -c "SET TRANSACTION SNAPSHOT '$SNAP'" \
     -c "COPY (SELECT $cols FROM public.$t) TO STDOUT" -c "COMMIT" > "$W/data" 2> "$W/err" \
    || fail_after_detach "$t export: $(head -c 200 "$W/err"); no subscription recreated, rerun this script"
  n=$(wc -l < "$W/data")
  us -1 -c "SET LOCAL session_replication_role = replica" -c "DELETE FROM public.$t" -c "COPY public.$t ($cols) FROM STDIN" \
     -c "DO \$chk\$ BEGIN IF (SELECT count(*) FROM public.$t) <> $n THEN RAISE EXCEPTION 'count mismatch on $t'; END IF; END \$chk\$" \
     < "$W/data" 2> "$W/err" \
    || fail_after_detach "$t load: $(head -c 200 "$W/err"); no subscription recreated, rerun this script"
  say "  $t: $n rows ($(( $(date +%s) - s ))s, $(du -h "$W/data" | cut -f1))"
done 3< "$W/tables"
rm -f "$W/data"
stop_exporter
say "all $NT tables reloaded at $L0 in $(( $(date +%s) - T0 ))s"

# ---- 5 recreate the subscription on the new slot; the conninfo goes over stdin, never argv
{ printf 'CREATE SUBSCRIPTION %s CONNECTION $cc$%s$cc$ PUBLICATION pt_global ' "$SUBNAME" "$SUBCONN"
  printf "WITH (create_slot = false, slot_name = '%s', copy_data = false, enabled = true, streaming = parallel, binary = false%s);\n" "$SUBNAME" "$FO_SUB"; } \
  | us -f - 2> "$W/err" || die "create subscription failed: $(head -c 200 "$W/err"). Slot $SUBNAME stays on the home database with the data at $L0: create the subscription by hand (copy_data = false), never rerun"
DETACHED=0; WROTE_SUBCONN=1   # the live subscription holds the conninfo again
say "subscription $SUBNAME recreated on slot $SUBNAME"

# ---- 6 verify: a worker, an active slot that is a failover slot where the home can have one
want_fo=f; [ -n "$FO_SLOT" ] && want_fo=t
st=""; sl=""
for _ in $(seq 1 60); do
  st=$(us -c "select coalesce(pid::text,'-')||'|'||coalesce(received_lsn::text,'-') from pg_stat_subscription where subname='$SUBNAME' and relid is null")
  sl=$(eu -c "select active||'|'||coalesce(to_jsonb(s)->>'failover','false') from pg_replication_slots s where slot_name='$SUBNAME'")
  case "$st|$sl" in -*|"|"*) ;; *"|true|"*|*"|t|"*) break ;; esac
  sleep 1
done
say "worker (pid|received): $st; home slot (active|failover): $sl"
case "$st" in -*|"") die "the subscription's worker did not start within 60 s: read this region's Postgres log" ;; esac
case "$sl" in true\|*|t\|*) ;; *) die "slot $SUBNAME is not active after 60 s: read this region's Postgres log" ;; esac
case "$sl" in *\|true) got_fo=t ;; *) got_fo=f ;; esac
[ "$got_fo" = "$want_fo" ] || die "slot $SUBNAME failover=$got_fo, expected $want_fo: ALTER SUBSCRIPTION $SUBNAME DISABLE; ... SET (failover = true); ... ENABLE"
say "replication resumed"
