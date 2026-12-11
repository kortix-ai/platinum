#!/usr/bin/env bash
# Rebuild global-table replication into a region (home publication pt_global -> this region's subscription)
# after the home database lost the region's logical slot. Run on the region's control plane as root:
#   sudo bash infra/scripts/global-replication-repair.sh          # preflight only: reads both ends, changes nothing
#   sudo bash infra/scripts/global-replication-repair.sh --yes    # repair
# Used once by hand on 2026-12-11 10:23-10:30Z for us-east (4.66 GB in 438 s, no read outage on us-east) after the
# 2026-12-10 15:05 resize of the home database dropped slot pt_us_east (docs/multi-region-db.md, "Replication is down").
# Steps:
#   1 preflight            subscription as observed; the home database has no slot of that name; reload role can write
#   2 detach subscription  DISABLE; SET (slot_name = NONE); DROP  (tables untouched)
#   3 slot + snapshot      CREATE_REPLICATION_SLOT <slot> LOGICAL pgoutput (SNAPSHOT 'export', FAILOVER true) -> L0
#   4 per table            export at the L0 snapshot to a file; load in ONE regional transaction (replica role,
#                          DELETE + COPY + count check); readers keep the old rows until that commit
#   5 subscription         CREATE SUBSCRIPTION with the original conninfo on the new slot (copy_data = false, failover = true)
#   6 verify               worker running, slot active, slot failover
# The slot is a failover slot so the next PlanetScale failover or resize keeps it, provided the home cluster's
# parameters sync_replication_slots and hot_standby_feedback are on (alert global_replication_failover_unprotected).
# Never prints a credential. Log /var/tmp/pt_repl_repair.log. Self-test: infra/scripts/global-replication-repair.selftest.sh.
set -uo pipefail
APPLY=0; [ "${1:-}" = "--yes" ] && APPLY=1
SUBNAME=${PT_REPL_SUBSCRIPTION:-pt_us_east}
case "$SUBNAME" in *[!a-z0-9_]*|"") echo "bad subscription name"; exit 2;; esac
W=${PT_REPL_WORKDIR:-/var/tmp/pt_repl_repair}; LOG=$W.log; mkdir -p "$W"; chmod 700 "$W"
say() { echo "$(date -u +%FT%TZ) $*" | tee -a $LOG; }
# The saved conninfo (credentials, 0600) survives an abort only once the subscription is gone: a rerun needs it then.
die() { say "ABORT: $*"; [ "${DETACHED:-0}" = 1 ] || [ -z "${SUB:-}" ] || rm -f "$W/subconn"; exit 1; }
set -a
# shellcheck disable=SC1090
. "${PT_REPL_ENV:-/etc/platinum/migrate.env}"
set +a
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
[ "$US_SSL" = "require" ] && US_SSL=verify-full
[ "$SSLM" = "disable" ] && US_SSL=disable
us() { PGHOST=$US_HOST PGPORT=$US_PORT PGUSER=$US_USER PGPASSWORD=$US_PASS PGDATABASE=$US_DB PGSSLMODE=$US_SSL PGSSLROOTCERT=$ROOT PGOPTIONS="-c statement_timeout=0 -c idle_in_transaction_session_timeout=0 -c lock_timeout=30s" psql -XAtq -F'|' -v ON_ERROR_STOP=1 "$@"; }

# ---- 1 preflight
SUB=$(us -c "select subenabled||'|'||coalesce(subslotname,'')||'|'||array_to_string(subpublications,',') from pg_subscription where subname='$SUBNAME'" 2>&1) || die "read subscription: $SUB"
if [ -n "$SUB" ]; then
  case "$SUB" in "true|$SUBNAME|pt_global"|"false|$SUBNAME|pt_global"|"t|$SUBNAME|pt_global"|"f|$SUBNAME|pt_global") ;; *) die "subscription not as observed: $SUB";; esac
  SUBCONN=$(us -c "select subconninfo from pg_subscription where subname='$SUBNAME'") || die "read conninfo"
  printf '%s' "$SUBCONN" > $W/subconn; chmod 600 $W/subconn
else
  [ -s $W/subconn ] || die "no subscription and no saved conninfo"
  SUBCONN=$(cat $W/subconn); say "subscription already dropped (rerun); using the saved conninfo"
fi
eval "$(printf '%s' "$SUBCONN" | python3 -c '
import sys, shlex
kv = dict(x.split("=",1) for x in shlex.split(sys.stdin.read()) if "=" in x)
m = {"host":"HOST","port":"PORT","user":"USER","password":"PASS","dbname":"DB"}
for k,v in kv.items():
    if k in m: print(f"export EU_{m[k]}={shlex.quote(v)}")
')"
eu() { PGHOST=$EU_HOST PGPORT=${EU_PORT:-5432} PGUSER=$EU_USER PGPASSWORD=$EU_PASS PGDATABASE=${EU_DB:-postgres} PGSSLMODE=$SSLM PGSSLROOTCERT=$ROOT PGOPTIONS="-c statement_timeout=0 -c idle_in_transaction_session_timeout=0" psql -XAtq -F'|' -v ON_ERROR_STOP=1 "$@"; }
SLOTS=$(eu -c "select count(*) from pg_replication_slots where slot_name='$SUBNAME'") || die "read home slots"
[ "$SLOTS" = "0" ] || die "the home database still has slot $SUBNAME: this repair is for a LOST slot. A slot that exists but does not advance is an apply error: read this region's Postgres log, do not rebuild"
EUV=$(eu -c "show server_version_num") || die "read home version"; USV=$(us -c "show server_version_num") || die "read regional version"
FO_SLOT=""; FO_SUB=""
[ "$EUV" -ge 170000 ] && FO_SLOT=", FAILOVER true"
[ "$EUV" -ge 170000 ] && [ "$USV" -ge 170000 ] && FO_SUB=", failover = true"
say "home params: sync_replication_slots=$(eu -c "select coalesce(current_setting('sync_replication_slots', true),'n/a')") hot_standby_feedback=$(eu -c "show hot_standby_feedback") (both must be on for the new slot to survive the next failover)"
eu -c "select tablename from pg_publication_tables where pubname='pt_global' order by 1" > $W/tables || die "read publication"
NT=$(wc -l < $W/tables); [ "$NT" -ge "${PT_REPL_MIN_TABLES:-40}" ] || die "publication lists $NT tables"
# The reload role must be able to DELETE and INSERT every published table on us-east (checked before anything changes).
NOPRIV=$(for t in $(cat $W/tables); do us -c "select case when has_table_privilege(current_user, 'public.$t', 'DELETE') and has_table_privilege(current_user, 'public.$t', 'INSERT') then '' else '$t' end"; done | grep -v '^$' | tr '\n' ' ')
[ -z "$NOPRIV" ] || die "reload role lacks DELETE/INSERT on: $NOPRIV"
RR=$(us -c "begin; set local session_replication_role = replica; select current_setting('session_replication_role'); rollback;" | grep -c replica)
[ "$RR" -ge 1 ] || die "cannot set session_replication_role = replica"
say "preflight ok: subscription=$SUB tables=$NT home-lsn=$(eu -c 'select pg_current_wal_lsn()') failover-slot=${FO_SLOT:+yes}"
if [ $APPLY = 0 ]; then rm -f $W/subconn; say "preflight only (no --yes): nothing changed"; exit 0; fi

# ---- 2 detach the subscription (keeps tables; never touches a remote slot)
if [ -n "$SUB" ]; then
  us -c "ALTER SUBSCRIPTION $SUBNAME DISABLE" || die "disable"
  us -c "ALTER SUBSCRIPTION $SUBNAME SET (slot_name = NONE)" || die "slot_name none"
  us -c "DROP SUBSCRIPTION $SUBNAME" || die "drop subscription"
  DETACHED=1
  say "subscription $SUBNAME dropped (tables untouched)"
fi

# ---- 3 slot + exported snapshot (the exporter stays open, idle, until every table has imported it)
FIFO=$W/exp.fifo; OUT=$W/exp.out; rm -f $FIFO $OUT; mkfifo $FIFO
( PGHOST=$EU_HOST PGPORT=${EU_PORT:-5432} PGUSER=$EU_USER PGPASSWORD=$EU_PASS PGSSLMODE=$SSLM PGSSLROOTCERT=$ROOT \
  PGKEEPALIVES=1 PGKEEPALIVES_IDLE=20 PGOPTIONS="-c statement_timeout=0" stdbuf -oL psql -XAtq "dbname=${EU_DB:-postgres} replication=database" < $FIFO > $OUT 2>&1 ) &
EXP=$!
exec 7>$FIFO
drop_slot() { eu -c "select pg_drop_replication_slot('$SUBNAME')" >/dev/null 2>&1 && say "dropped home slot $SUBNAME (abort cleanup)"; }
echo "CREATE_REPLICATION_SLOT $SUBNAME LOGICAL pgoutput (SNAPSHOT 'export'$FO_SLOT);" >&7
for _ in $(seq 1 120); do grep -q '|' $OUT 2>/dev/null && break; kill -0 $EXP 2>/dev/null || break; sleep 0.5; done
LINE=$(grep '|' $OUT | head -1)
[ -n "$LINE" ] || { say "exporter said: $(head -c 300 $OUT)"; exec 7>&-; drop_slot; die "slot creation failed"; }
L0=$(echo "$LINE" | cut -d'|' -f2); SNAP=$(echo "$LINE" | cut -d'|' -f3)
say "slot $SUBNAME created on the home database: consistent point $L0, snapshot $SNAP"

# ---- 4 per table: export at the snapshot, load in one transaction with a count check
FAILED=""; T0=$(date +%s)
for t in $(cat $W/tables); do
  kill -0 $EXP 2>/dev/null || { FAILED="exporter gone before $t"; break; }
  cols=$(eu -c "select string_agg(quote_ident(attname), ',' order by attnum) from pg_attribute where attrelid='public.$t'::regclass and attnum>0 and not attisdropped and attgenerated=''") || { FAILED="$t cols"; break; }
  s=$(date +%s)
  if ! eu -c "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" -c "SET TRANSACTION SNAPSHOT '$SNAP'" \
          -c "COPY (SELECT $cols FROM public.$t) TO STDOUT" -c "COMMIT" > $W/data 2> $W/err; then
    FAILED="$t export: $(head -c 200 $W/err)"; break
  fi
  n=$(wc -l < $W/data)
  if ! us -1 -c "SET LOCAL session_replication_role = replica" -c "DELETE FROM public.$t" -c "COPY public.$t ($cols) FROM STDIN" \
          -c "DO \$chk\$ BEGIN IF (SELECT count(*) FROM public.$t) <> $n THEN RAISE EXCEPTION 'count mismatch on $t'; END IF; END \$chk\$" \
          < $W/data 2> $W/err; then
    FAILED="$t load: $(head -c 200 $W/err)"; break
  fi
  say "  $t: $n rows ($(( $(date +%s) - s ))s, $(du -h $W/data | cut -f1))"
done
rm -f $W/data
exec 7>&-; wait $EXP 2>/dev/null
if [ -n "$FAILED" ]; then drop_slot; die "copy failed ($FAILED); no subscription recreated — rerun this script"; fi
say "all $NT tables reloaded at $L0 in $(( $(date +%s) - T0 ))s"

# ---- 5 recreate the subscription on the existing slot; the conninfo goes over stdin, never argv
{ printf 'CREATE SUBSCRIPTION %s CONNECTION $cc$%s$cc$ PUBLICATION pt_global ' "$SUBNAME" "$SUBCONN"
  printf "WITH (create_slot = false, slot_name = '%s', copy_data = false, enabled = true, streaming = parallel, binary = false%s);\n" "$SUBNAME" "$FO_SUB"; } \
  | us -f - 2> $W/err || { say "create subscription failed: $(head -c 200 $W/err)"; die "slot $SUBNAME kept on the home database with the data at $L0: recreate the subscription"; }
say "subscription $SUBNAME recreated on slot $SUBNAME"

# ---- 6 verify
for _ in $(seq 1 30); do
  st=$(us -c "select coalesce(pid::text,'-')||'|'||coalesce(received_lsn::text,'-') from pg_stat_subscription where subname='$SUBNAME' and relid is null")
  case "$st" in -*|"") sleep 2;; *) break;; esac
done
say "worker: $st; home slot (active|lsn|failover): $(eu -c "select active||'|'||coalesce(confirmed_flush_lsn::text,'-')||'|'||coalesce(to_jsonb(s)->>'failover','n/a') from pg_replication_slots s where slot_name='$SUBNAME'")"
rm -f $W/subconn $FIFO $OUT $W/err
