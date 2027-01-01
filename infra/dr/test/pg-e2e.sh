#!/usr/bin/env bash
# Postgres round trip on local containers (docker, 127.0.0.1 only):
#   seed S3 objects + a tiny schema mimicking sandboxes.snap_refs_*, templates, volume_commits
#   -> dr-sync -> db-export.sh -> dr-sync --db-dump -> change a mutable object after the dump
#   -> restore-drill into a scratch Postgres (pass), then with a chunk removed from DR (fail),
#   plus the scratch guards, the no-secret-in-argv check and what pg_dump ran on the server.
#   bash test/pg-e2e.sh        (restarts the MinIO pair; test/minio.sh stop + docker rm -f ptdr-pg-prod ptdr-pg-scratch to clean up)
# Transcript: test/run/pg-e2e.log. Exit 0 iff every check passed.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
R="$HERE/run"
PG_IMAGE="${PTDR_PG_IMAGE:-postgres:18}"
PROD_PORT="${PTDR_PG_PROD_PORT:-15441}"
SCRATCH_PORT="${PTDR_PG_SCRATCH_PORT:-15442}"
REGION=pg

bash "$HERE/minio.sh" start >/dev/null || { echo "minio start failed"; exit 1; }
LOG="$R/pg-e2e.log"; : > "$LOG"
PASS=0; FAIL=0
say() { echo "$*" | tee -a "$LOG"; }
check() { if [ "$2" = 0 ]; then PASS=$((PASS + 1)); say "PASS  $1${3:+  ($3)}"; else FAIL=$((FAIL + 1)); say "FAIL  $1${3:+  ($3)}"; fi; }
umask 077
rnd() { head -c18 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# ---- two Postgres servers; the "production" one logs every statement ----
docker rm -f ptdr-pg-prod ptdr-pg-scratch >/dev/null 2>&1 || true
for name in prod scratch; do
  pw="$(rnd)"
  printf 'POSTGRES_USER=admin\nPOSTGRES_PASSWORD=%s\nPOSTGRES_DB=platinum\n' "$pw" > "$R/pg-$name.docker.env"
  if [ "$name" = prod ]; then port=$PROD_PORT; extra=(-c log_statement=all); else port=$SCRATCH_PORT; extra=(); fi
  docker run -d --name "ptdr-pg-$name" -p "127.0.0.1:$port:5432" --env-file "$R/pg-$name.docker.env" \
    --tmpfs /var/lib/postgresql:rw,size=768m "$PG_IMAGE" "${extra[@]}" >/dev/null
  printf 'postgres://admin:%s@127.0.0.1:%s/platinum?sslmode=disable\n' "$pw" "$port" > "$R/pg-$name.admin.url"
done
for name in prod scratch; do
  for _ in $(seq 1 60); do docker exec "ptdr-pg-$name" pg_isready -U admin -d platinum >/dev/null 2>&1 && break; sleep 0.5; done
done
sleep 1
psql_prod() { docker exec -i ptdr-pg-prod psql -X -q -v ON_ERROR_STOP=1 -U admin -d platinum; }

say "== pg e2e $(date -u +%FT%TZ) image $PG_IMAGE, pg_dump $(pg_dump --version | awk '{print $3}')"

# ---- seed: S3 objects and the rows that reference them; a least-privilege dump role ----
bun "$HERE/pg-seed.ts" "$R/src.env" > "$R/seed.sql" 2>>"$LOG"; rc=$?
psql_prod < "$R/seed.sql" >>"$LOG" 2>&1 || rc=1
check "seed: objects in the fake region bucket and rows in the production Postgres" $rc
DRPW="$(rnd)"
# The password reaches psql on stdin, never argv. The role carries a 30 s
# statement_timeout like the app role (db/client.ts); pg_dump must lift it.
psql_prod >>"$LOG" 2>&1 <<SQL
create role platinum_dr login password '$DRPW';
grant pg_read_all_data to platinum_dr;
alter role platinum_dr set statement_timeout = '30s';
SQL
printf 'postgres://platinum_dr:%s@127.0.0.1:%s/platinum?sslmode=disable\n' "$DRPW" "$PROD_PORT" > "$R/pg-prod.dr.url"

# ---- argv-recording shims: prove no secret is ever an argument ----
mkdir -p "$R/shim"; : > "$R/argv.log"
for t in pg_dump psql pg_restore; do
  real="$(command -v "$t")"
  # shellcheck disable=SC2016  # $0 and $* belong to the shim, not to this shell
  printf '#!/bin/sh\nprintf "%%s\\n" "$0 $*" >> "%s/argv.log"\nexec "%s" "$@"\n' "$R" "$real" > "$R/shim/$t"
  chmod 755 "$R/shim/$t"
done
export PATH="$R/shim:$PATH"
rm -rf "$R/pgstate"
sync() { PT_DR_ENABLED=1 bun "$ROOT/dr-sync.ts" --region "$REGION" --source-env "$R/src.env" --target-env "$R/dst.env" --state-dir "$R/pgstate" --min-age 0s --quiet "$@"; }

# ---- 1. objects first, then the dump, then a sync that binds it ----
sync > "$R/sync1.json" 2>>"$LOG"; check "dr-sync before the dump" $? "$(cat "$R/sync1.json")"

DATABASE_URL="$(cat "$R/pg-prod.dr.url")" bash "$ROOT/db-export.sh" --region "$REGION" --dry-run --work-dir "$R/dryexport" > "$R/dry.out" 2>>"$LOG"; rc=$?
if [ $rc = 0 ] && [ -s "$(tail -1 "$R/dry.out")" ] && [ "$(stat -c %a "$R/dryexport")" = 700 ] && [ ! -e "$R/dryexport/pgpass" ]; then ok=0; else ok=1; fi
check "db-export --dry-run: dump kept in a 0700 dir, pgpass removed, nothing uploaded" $ok "exit $rc"
rm -rf "$R/dryexport"

out="$(PT_DR_ENABLED=1 bash "$ROOT/db-export.sh" --region "$REGION" --target-env "$R/dst.env" --database-url-stdin < "$R/pg-prod.dr.url" 2>>"$LOG")"; rc=$?
SIDECAR="$(printf '%s\n' "$out" | tail -1)"
if [ $rc = 0 ] && [[ "$SIDECAR" =~ ^db/[0-9]{8}T[0-9]{6}Z\.dump\.json$ ]]; then ok=0; else ok=1; fi
check "db-export (URL on stdin): dump + sidecar uploaded" $ok "exit $rc, sidecar $SIDECAR"

! grep -qF "$DRPW" "$R/argv.log" && grep -q '^.*pg_dump --format=custom' "$R/argv.log"
check "no database password in any pg_dump/psql/pg_restore argv" $? "$(grep -c '' "$R/argv.log") recorded invocations"
docker logs ptdr-pg-prod > "$R/pg-prod.server.log" 2>&1
grep -q 'SET statement_timeout = 0' "$R/pg-prod.server.log" \
  && grep -q 'ISOLATION LEVEL REPEATABLE READ, READ ONLY' "$R/pg-prod.server.log" \
  && grep -Eq 'LOCK TABLE .*public\.sandboxes.* IN ACCESS SHARE MODE' "$R/pg-prod.server.log" \
  && ! grep -Eq 'IN (SHARE|EXCLUSIVE|ACCESS EXCLUSIVE|ROW EXCLUSIVE|SHARE ROW EXCLUSIVE|SHARE UPDATE EXCLUSIVE) MODE' "$R/pg-prod.server.log"
check "pg_dump on the server: one REPEATABLE READ READ ONLY snapshot, ACCESS SHARE locks only, statement_timeout lifted" $?

sync --db-dump "$SIDECAR" > "$R/sync2.json" 2>>"$LOG"; rc=$?
RUNID="$(sed -n 's/.*"runId":"\([^"]*\)".*/\1/p' "$R/sync2.json")"
check "dr-sync --db-dump binds the dump into restore point $RUNID" $rc

# ---- 2. after the dump, a mutable object the dump references changes ----
bun -e "import { side, putParts } from '$HERE/s3util.ts'; await putParts(side('$R/src.env'), 'prod/backups/sbx_a.tar.zst', [5 << 20, 2 << 20]);" >>"$LOG" 2>&1
sync > "$R/sync3.json" 2>>"$LOG"; check "dr-sync after the change (the DR's current backup is now newer than the dump's)" $?

# ---- 3. the drill ----
drill() { PT_DR_SCRATCH_DATABASE_URL="$(cat "$R/pg-scratch.admin.url")" bun "$ROOT/restore-drill.ts" --region "$REGION" --run "$RUNID" --target-env "$R/dst.env" --chunks 100 --blocks 100 "$@"; }
drill --out "$R/drill1.json" > "$R/drill1.txt" 2>>"$LOG"; rc=$?
cat "$R/drill1.txt" >> "$LOG"
check "restore-drill: dump restored into the scratch Postgres, every sampled reference verified (exit 0)" $rc "$(tail -1 "$R/drill1.txt")"
J="$R/drill1.json"
n() { jq "[.rows[] | select($1)] | length" "$J"; }
if [ "$(n '.result=="FAIL"')" = 0 ] \
  && [ "$(n '.check=="pg_restore" and .result=="PASS"')" = 1 ] \
  && [ "$(n '.check=="resume descriptor ETag" and .result=="PASS"')" = 2 ] \
  && [ "$(n '(.check|startswith("rootfs chunks")) and .result=="PASS"')" = 3 ] \
  && [ "$(n '.check=="sidecar sha256" and .result=="PASS"')" = 2 ] \
  && [ "$(n '.check=="backup ETag" and .result=="PASS" and (.detail|test("noncurrent"))')" = 1 ] \
  && [ "$(n '.check=="archive ETag" and .result=="PASS"')" = 1 ] \
  && [ "$(n '.kind=="template" and (.check|startswith("template chunks")) and .result=="PASS"')" = 2 ] \
  && [ "$(n '.check=="image.json sha256" and .result=="PASS"')" = 2 ] \
  && [ "$(n '.check=="index.bin sha256" and .result=="PASS"')" = 2 ] \
  && [ "$(n '(.check|startswith("blocks of one segment")) and .result=="PASS"')" = 2 ] \
  && [ "$(n '(.detail|test("1 via recipe"))')" = 1 ] \
  && [ "$(n '.id=="tpl_other" and .result=="WARN"')" = 1 ] \
  && [ "$(n '.id=="sbx_c" and .result=="WARN"')" = 2 ] \
  && [ "$(n '.id=="sbx_run" or .id=="sbx_del"')" = 0 ]; then ok=0; else ok=1; fi
check "drill table: descriptors (2), manifests+chunks, sidecars, backup via a NONCURRENT DR version, archive, templates (2), volume image/index/maps/blocks incl. a recipe+pack; other-bucket and legacy rows WARN; running/deleted rows not sampled" $ok \
  "$(n '.result=="PASS"') pass, $(n '.result=="WARN"') warn"

# ---- 4. a referenced chunk missing from DR must fail the drill ----
CHUNK="$(bun -e "import { side, getBytes } from '$HERE/s3util.ts'; const s = side('$R/src.env'); const sql = await Bun.file('$R/seed.sql').text(); const k = /'(prod\/vms\/sbx_a\/generations\/[^']+\/rootfs\.manifest)'/.exec(sql)![1]; const m = JSON.parse((await getBytes(s, k)).toString()); console.log('prod/chunks/' + m.chunks[2].slice(0, 2) + '/' + m.chunks[2]);")"
bun -e "import { side, rm } from '$HERE/s3util.ts'; await rm(side('$R/dst.env'), 'dr/$REGION/$CHUNK');" >>"$LOG" 2>&1
drill --skip-restore --out "$R/drill2.json" > "$R/drill2.txt" 2>>"$LOG"; rc=$?
cat "$R/drill2.txt" >> "$LOG"
[ $rc = 1 ] && jq -e '[.rows[] | select(.id=="sbx_a" and .result=="FAIL" and (.check|startswith("rootfs chunks")) and (.detail|test("missing")))] | length == 1' "$R/drill2.json" >/dev/null
check "a chunk removed from DR: the drill FAILs that sandbox's rootfs chunks (exit 1)" $? "exit $rc"

# ---- 5. scratch guards ----
out="$(PT_DR_SCRATCH_DATABASE_URL="$(cat "$R/pg-prod.admin.url")" DATABASE_URL="$(cat "$R/pg-prod.admin.url")" bun "$ROOT/restore-drill.ts" --region "$REGION" --run "$RUNID" --target-env "$R/dst.env" 2>&1)"; rc=$?
[ $rc = 1 ] && grep -q 'same as DATABASE_URL' <<<"$out"; check "drill refuses a scratch URL equal to DATABASE_URL" $? "exit $rc"
out="$(drill 2>&1)"; rc=$?
[ $rc = 1 ] && grep -q 'already holds' <<<"$out"; check "drill refuses to restore into a non-empty scratch database" $? "exit $rc"
out="$(PT_DR_SCRATCH_DATABASE_URL='postgres://x:y@db.eu-central-1.psdb.cloud/platinum' bun "$ROOT/restore-drill.ts" --region "$REGION" --run "$RUNID" --target-env "$R/dst.env" 2>&1)"; rc=$?
[ $rc = 1 ] && grep -q 'PlanetScale' <<<"$out"; check "drill refuses a PlanetScale host as scratch" $? "exit $rc"

say ""
if [ "$FAIL" = 0 ]; then say "PG E2E PASSED: $PASS pass, 0 fail"; else say "PG E2E FAILED: $PASS pass, $FAIL fail"; fi
[ "$FAIL" = 0 ]
