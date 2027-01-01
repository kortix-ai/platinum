#!/usr/bin/env bash
# lane-roll.sh — put the giga load lane on ONE exact commit, everywhere (load-lane.md).
#
#   research_notes/autoeng-loop/lane-roll.sh <sha> [--proof | --prepare]
#
#   <sha>    normally the prod head: git fetch gh prod && git rev-parse gh/prod
#   --proof  after the roll, still under the same lock: giga correctness (light, --parallel 2)
#            and ch_round.py --lane (3 local + 2 remote resumes per host, 0 SIGSYS)
#   --prepare  steps 1-3 only: build, verify and keep the bundle locally; the lane is not touched
#
# What it does, in this order:
#   laptop  1. builds the host binaries at <sha> exactly as prod does (infra/build-host-binaries.sh:
#              docker golang:1.22, CGO_ENABLED=0, -ldflags "-s -w -X main.agentVersion=git:<sha12>")
#              and refuses a binary whose stamp is not git:<sha12>
#           2. copies prod's Cloud Hypervisor off one prod host (scp, a read) and refuses it unless its
#              sha256 starts with $CH_WANT and it carries every deploy-ch.sh patch marker
#           3. reads prod's capacity/limit config (BEGIN READ ONLY ... ROLLBACK)
#           4. uploads the bundle to the bench CP and starts remote.sh there as a transient unit,
#              inside ONE lane-run hold of /run/giga-lane.lock, then follows its log
#   bench   5. lane CP: rsync the tree into /opt/platinum (node_modules, dist protected), host binaries
#              into /opt/platinum/dist, bun install --frozen-lockfile with the pinned Bun, drizzle
#              migrate, every apps/api/migrations/2026-*.sql not yet in the ledger
#              /etc/platinum/lane-hand-migrations.ledger (never bauth_cutover.sql), PT_SOURCE_VERSION,
#              restart platinum-lane-cp, gate on GET / sourceVersion and /health 200
#           6. config parity: every prod limits.* placement.* overcommit.* create.* backup.* key
#              (not limits.org_overrides, not placement.regions) PUT on CP loopback where it differs
#           7. hosts, one at a time: infra/deploy-ch.sh patched (prod's CH), infra/deploy-hosts.sh
#              (source, host-agent, invm-agent, pt-ka, pt-volfs, units, edge, health-gated restart),
#              deploy-ch.sh verify, then gate on the binaries on disk and on the lane CP's hosts row
#              (ready, agent_version git:<sha12>, fresh heartbeat)
#
# Needs: docker; ~/.ssh/pt_bench_ed25519 (bench CP); ~/.ssh/platinum_prod_ed25519 (prod, READ only:
# one scp and one read-only query). The lane keys never leave the bench CP. No secret is printed or
# put in argv: the DB URL becomes PG* env vars, the admin token reaches curl on stdin.
#
# LEDGER_SEED=<file> adopts a CP whose dated SQL was applied without a ledger: the file ("<sha256> <name>"
# lines) becomes /etc/platinum/lane-hand-migrations.ledger, only if the CP has no ledger yet.
#
# A dropped laptop session does not cut a roll in half: the work is the unit lane-roll-<sha12> on the
# bench CP. Re-follow it with
#   ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 tail -F /root/lane-roll/<sha12>/roll.log
# and read /root/lane-roll/<sha12>/status for the verdict. The lock is lane-run's: it is released
# when the unit ends, however it ends.
set -euo pipefail

REV=""; PROOF=0; PREPARE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --proof) PROOF=1 ;;
    --prepare) PREPARE=1 ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    -*) echo "unknown flag: $1" >&2; exit 2 ;;
    *) REV=$1 ;;
  esac
  shift
done
[ -n "$REV" ] || { sed -n '2,10p' "$0"; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
SHA=$(git -C "$REPO" rev-parse --verify "${REV}^{commit}")
SHA12=${SHA:0:12}

BENCH=${BENCH:-root@78.232.61.137}
BENCH_KEY=${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}
PROD_KEY=${PROD_KEY:-$HOME/.ssh/platinum_prod_ed25519}
PROD_CP=${PROD_CP:-ubuntu@51.158.243.127}
PROD_CH_HOST=${PROD_CH_HOST:-ubuntu@51.158.248.121}   # any prod host already on the patched CH
CH_WANT=${CH_WANT:-34667cc23b8a}                       # prod's CH (patches 0001-0006) since 2026-10-18
LOCK_WAIT=${LOCK_WAIT:-3600}
PROD_REMOTE=${PROD_REMOTE:-gh}

log() { printf '\033[36m▶ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
SSHO=(-o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
bench() { ssh -i "$BENCH_KEY" "${SSHO[@]}" "$BENCH" "$@"; }
first_stamp() { strings "$1" | grep -oE 'git:[0-9a-f]{12}(-dirty)?' | awk 'NR == 1 { f = $0 } END { print f }'; }
sha256() { shasum -a 256 "$1" 2>/dev/null | cut -c1-64 || sha256sum "$1" | cut -c1-64; }

prod_head=$(git -C "$REPO" ls-remote "$PROD_REMOTE" refs/heads/prod 2>/dev/null | cut -f1 || true)
if [ -n "$prod_head" ] && [ "$prod_head" != "$SHA" ]; then
  log "note: $SHA12 is not the prod head (${prod_head:0:12}); rolling it anyway"
fi
log "lane roll to git:$SHA12 ($(git -C "$REPO" log -1 --format=%s "$SHA" | cut -c1-90))"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/lane-roll.XXXXXX")
cleanup() {
  git -C "$REPO" worktree remove --force "$WORK/tree" >/dev/null 2>&1 || true
  [ "$PREPARE" = 1 ] || rm -rf "$WORK"
}
trap cleanup EXIT
B="$WORK/bundle"; mkdir -p "$B/dist"

# 1. host binaries at exactly <sha>
git -C "$REPO" worktree add --detach "$WORK/tree" "$SHA" >/dev/null 2>&1
( cd "$WORK/tree" && bash infra/build-host-binaries.sh ) | tail -1
for bin in host-agent cache-agent invm-agent pt-ka pt-volfs; do
  [ -s "$WORK/tree/dist/$bin" ] || die "build left no dist/$bin"
  cp "$WORK/tree/dist/$bin" "$B/dist/$bin"
done
stamp=$(first_stamp "$B/dist/host-agent" || true)
[ "$stamp" = "git:$SHA12" ] || die "dist/host-agent is stamped '${stamp:-none}', not git:$SHA12"
file "$B/dist/host-agent" | grep -q 'ELF.*x86-64' || die "dist/host-agent is not linux/amd64"
log "host-agent built: $stamp"

# 2. prod's Cloud Hypervisor (a read: scp of the installed binary)
if [ -n "${CH_BIN:-}" ]; then cp "$CH_BIN" "$B/cloud-hypervisor"
else scp -q -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST:/usr/local/bin/cloud-hypervisor" "$B/cloud-hypervisor"; fi
# cp and scp keep the source's mode, and deploy-ch.sh runs the staged copy: 2026-12-25 a 0644 copy
# failed every lane roll as "Permission denied is not v52".
chmod 0755 "$B/cloud-hypervisor"
ch_sha=$(sha256 "$B/cloud-hypervisor")
case "$ch_sha" in "$CH_WANT"*) ;; *) die "CH from ${CH_BIN:-$PROD_CH_HOST} is ${ch_sha:0:12}, wanted $CH_WANT" ;; esac
require=$(sed -n 's/^REQUIRE="\${PT_CH_REQUIRE:-\(.*\)}"$/\1/p' "$WORK/tree/infra/deploy-ch.sh")
[ -n "$require" ] || die "cannot read the CH patch markers from infra/deploy-ch.sh"
rest=$require
while [ -n "$rest" ]; do
  m=${rest%%|*}; [ "$m" = "$rest" ] && rest="" || rest=${rest#*|}
  [ -z "$m" ] || grep -aqF -- "$m" "$B/cloud-hypervisor" || die "CH ${ch_sha:0:12} lacks patch marker '$m'"
done
printf '%s\n' "$ch_sha" > "$B/ch.sha256"
log "CH ${ch_sha:0:12}: every patch marker present"

# 3. prod's capacity and limit config, read-only
ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CP" \
  "sudo -n bash -c 'set -a; . /etc/platinum.env; set +a; exec python3 -'" \
  > "$B/prod-config.tsv" <<'PY'
import os
import subprocess
import urllib.parse

parsed = urllib.parse.urlparse(os.environ["DATABASE_URL"])
query = urllib.parse.parse_qs(parsed.query)
env = {**os.environ, "PGHOST": parsed.hostname or "127.0.0.1",
       "PGPORT": str(parsed.port or 5432), "PGUSER": urllib.parse.unquote(parsed.username or ""),
       "PGPASSWORD": urllib.parse.unquote(parsed.password or ""), "PGDATABASE": parsed.path.lstrip("/")}
env.pop("DATABASE_URL", None)
if "sslmode" in query:
    env["PGSSLMODE"] = query["sslmode"][0]
sql = """BEGIN READ ONLY;
SELECT key || E'\\t' || value::text FROM app_config
 WHERE (key LIKE 'limits.%' OR key LIKE 'placement.%' OR key LIKE 'overcommit.%'
        OR key LIKE 'create.%' OR key LIKE 'backup.%')
   AND key NOT IN ('limits.org_overrides', 'placement.regions')
 ORDER BY key;
ROLLBACK;
"""
subprocess.run(["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"],
               input=sql, text=True, check=True, env=env)
PY
[ -s "$B/prod-config.tsv" ] || die "prod config read returned nothing"
log "prod config: $(wc -l < "$B/prod-config.tsv" | tr -d ' ') parity keys read"

# 4. bundle → bench CP, run under the lane lock
git -C "$REPO" archive --format=tar "$SHA" -- . \
  ':(exclude)apps/api/.env.dev' ':(exclude)apps/api/.env.staging' ':(exclude)apps/api/.env.prod' > "$B/tree.tar"
cp "$HERE/ch_round.py" "$B/ch_round.py"
if [ -n "${LEDGER_SEED:-}" ]; then cp "$LEDGER_SEED" "$B/ledger.seed"; else : > "$B/ledger.seed"; fi
cat > "$B/remote.sh" <<'REMOTE'
#!/bin/bash
# Runs on the bench CP, inside lane-run (the lane lock is held for all of it). Written by lane-roll.sh.
set -euo pipefail
SHA=$1; PROOF=${2:-0}; SHA12=${SHA:0:12}; WANT=git:$SHA12; CP_WANT=git:$SHA
D=$(cd "$(dirname "$0")" && pwd)
LANE_CP=root@78.232.61.154; CP_KEY=/root/.ssh/lane_cp_ed25519; CP_URL=http://78.232.61.154:3000
LANE_HOSTS=(195.154.103.233 195.154.103.228); HOST_KEY=/root/.ssh/lane_hosts_ed25519
SSHO=(-o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=40)
log() { printf '[%s] %s\n' "$(date -u +%T)" "$*"; }
die() { log "FAIL: $*"; echo "FAIL $*" > "$D/status"; exit 1; }
trap 'rc=$?; if [ $rc -ne 0 ] && ! grep -q . "$D/status" 2>/dev/null; then echo "FAIL exit $rc" > "$D/status"; fi' EXIT
: > "$D/status"
cpsh() { ssh -i "$CP_KEY" "${SSHO[@]}" "$LANE_CP" "$@"; }
cpq() { cpsh /root/lane-roll-q.sh; }   # SQL on stdin → rows 'a|b|c' (lane CP DB)
log "lane roll to $WANT; lock: $(cat /run/giga-lane.owner 2>/dev/null)"

T=$D/tree; rm -rf "$T"; mkdir -p "$T/dist"; tar -xf "$D/tree.tar" -C "$T"
for b in host-agent cache-agent invm-agent pt-ka pt-volfs; do install -m0755 "$D/dist/$b" "$T/dist/$b"; done

# ── 1. control plane ────────────────────────────────────────────────────────
scp -q -i "$CP_KEY" "${SSHO[@]}" "$D/tree.tar" "$LANE_CP:/tmp/lane-roll-$SHA12.tar"
cpsh "rm -rf /tmp/lane-roll-$SHA12-dist && mkdir -p /tmp/lane-roll-$SHA12-dist"
scp -q -i "$CP_KEY" "${SSHO[@]}" "$D"/dist/* "$LANE_CP:/tmp/lane-roll-$SHA12-dist/"
scp -q -i "$CP_KEY" "${SSHO[@]}" "$D/ledger.seed" "$LANE_CP:/tmp/lane-roll-$SHA12-dist/ledger.seed"
cpsh 'cat > /root/lane-roll-q.sh && chmod 700 /root/lane-roll-q.sh' <<'Q'
#!/bin/bash
# SQL on stdin against the lane CP's DB. DATABASE_URL becomes PG* env vars, never argv.
set -euo pipefail
set -a; . /etc/platinum/control-plane.env; set +a
eval "$(python3 -c '
import os, shlex, urllib.parse as u
p = u.urlparse(os.environ["DATABASE_URL"]); q = u.parse_qs(p.query)
env = {"PGHOST": p.hostname or "127.0.0.1", "PGPORT": p.port or 5432, "PGUSER": u.unquote(p.username or ""),
       "PGPASSWORD": u.unquote(p.password or ""), "PGDATABASE": p.path.lstrip("/")}
if "sslmode" in q: env["PGSSLMODE"] = q["sslmode"][0]
print("\n".join(f"export {k}={shlex.quote(str(v))}" for k, v in env.items()))')"
exec psql -X -q -At -F'|' -v ON_ERROR_STOP=1 "$@"
Q
log "cp: install, migrate, restart"
cpsh "bash -s -- $SHA" <<'CP'
set -euo pipefail
SHA=$1; SHA12=${SHA:0:12}; WANT=git:$SHA
ENVF=/etc/platinum/control-plane.env; LEDGER=/etc/platinum/lane-hand-migrations.ledger
STAGE=/tmp/lane-roll-$SHA12
ver() { curl -s --max-time 5 http://127.0.0.1:3000/ | python3 -c 'import sys, json; print(json.load(sys.stdin).get("sourceVersion", ""))' 2>/dev/null || true; }
rm -rf "$STAGE"; mkdir -p "$STAGE"; tar -xf "$STAGE.tar" -C "$STAGE"
before=$(ver); echo "cp: was serving ${before:-unknown}"
# The Bun prod's control plane runs: deploy-bundle.sh's PT_CP_BUN_VERSION.
BUNV=$(sed -n 's/^PT_CP_BUN_VERSION="\${PT_CP_BUN_VERSION:-\([0-9.]*\)}"$/\1/p' "$STAGE/infra/deploy-bundle.sh")
[ -n "$BUNV" ] || { echo "cp: cannot read PT_CP_BUN_VERSION"; exit 1; }
BUN=/opt/bun-$BUNV/bun
if [ "$("$BUN" --version 2>/dev/null || true)" != "$BUNV" ]; then
  PT_HOST_BUN_VERSION=$BUNV PT_HOST_BUN_BUILD=auto PT_HOST_BUN_BIN=$BUN PT_HOST_BUN_MARKER=/opt/bun-$BUNV/.platinum-bun \
    bash "$STAGE/infra/scripts/install-host-bun.sh" >/dev/null
fi
[ "$("$BUN" --version)" = "$BUNV" ] || { echo "cp: $BUN is not Bun $BUNV"; exit 1; }
if ! systemctl cat platinum-lane-cp | grep -q "^ExecStart=$BUN "; then
  sed -i "s#^ExecStart=[^ ]*bun #ExecStart=$BUN #" /etc/systemd/system/platinum-lane-cp.service
  systemctl daemon-reload
fi
echo "cp: Bun $BUNV ($BUN)"
rsync -a --delete --filter 'protect node_modules' --filter 'protect dist' "$STAGE/" /opt/platinum/
mkdir -p /opt/platinum/dist
for b in host-agent cache-agent invm-agent pt-ka pt-volfs; do install -m0755 "$STAGE-dist/$b" "/opt/platinum/dist/$b"; done
cd /opt/platinum/apps/api
"$BUN" install --frozen-lockfile --force >/dev/null </dev/null
"$BUN" -e 'await import("better-auth"); await import("@better-auth/oauth-provider");' </dev/null
echo "cp: dependencies installed from the frozen lockfile; auth runtime loads"
n0=$(echo 'select count(*) from drizzle.__drizzle_migrations' | /root/lane-roll-q.sh)
( set -a; . "$ENVF"; set +a; PT_MIGRATE_LOCK_TIMEOUT=10s "$BUN" src/db/migrate.ts </dev/null ) 2>&1 | tail -5
n1=$(echo 'select count(*) from drizzle.__drizzle_migrations' | /root/lane-roll-q.sh)
echo "cp: drizzle migrations $n0 -> $n1"
# Hand-run SQL: every dated file whose exact bytes are not in the ledger yet. A missing ledger means
# a fresh CP: all of them. bauth_cutover.sql TRUNCATEs the identity tables and is never run.
if [ ! -e "$LEDGER" ] && [ -s "$STAGE-dist/ledger.seed" ]; then
  install -m600 "$STAGE-dist/ledger.seed" "$LEDGER"; echo "cp: ledger seeded with $(grep -c '^[0-9a-f]' "$LEDGER") already-applied files"
fi
touch "$LEDGER"; chmod 600 "$LEDGER"; applied=""
for f in /opt/platinum/apps/api/migrations/2026-*.sql; do
  b=$(basename "$f")
  case "$b" in *bauth_cutover*) continue ;; esac
  h=$(sha256sum "$f" | cut -c1-64)
  grep -qxF "$h $b" "$LEDGER" && continue
  echo "cp: apply $b"
  /root/lane-roll-q.sh < "$f" >/dev/null
  echo "$h $b" >> "$LEDGER"; applied="$applied $b"
done
echo "cp: hand-run migrations applied:${applied:- none} (ledger: $(grep -c "^[0-9a-f]" "$LEDGER" || true) files)"
echo "cp: invalid indexes: $(echo 'select count(*) from pg_index where not indisvalid' | /root/lane-roll-q.sh)"
sed -i '/^PT_SOURCE_VERSION=/d' "$ENVF"; echo "PT_SOURCE_VERSION=$WANT" >> "$ENVF"
echo "$WANT" > /root/lane-source-version
systemctl restart platinum-lane-cp </dev/null
v=""; h=""
for _ in $(seq 1 90); do
  v=$(ver); h=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3000/health || true)
  [ "$v" = "$WANT" ] && [ "$h" = 200 ] && break
  sleep 2
done
if [ "$v" != "$WANT" ] || [ "$h" != 200 ]; then
  journalctl -u platinum-lane-cp -n 40 --no-pager -o cat | cut -c1-300
  echo "cp: NOT healthy on $WANT (GET / ${v:-none}, /health ${h:-none})"; exit 1
fi
echo "cp: ${before:-unknown} -> $v, /health $h"
rm -rf "$STAGE" "$STAGE.tar" "$STAGE-dist"
CP
pub=$(curl -s --max-time 10 "$CP_URL/" | python3 -c 'import sys, json; print(json.load(sys.stdin).get("sourceVersion", ""))' || true)
[ "$pub" = "$CP_WANT" ] || die "public GET $CP_URL/ reports '${pub:-nothing}', not $CP_WANT"
log "cp: $CP_URL/ serves $pub"

# ── 2. config parity with prod ──────────────────────────────────────────────
scp -q -i "$CP_KEY" "${SSHO[@]}" "$D/prod-config.tsv" "$LANE_CP:/tmp/lane-roll-prod-config.tsv"
cpsh 'bash -s' <<'CFG'
set -euo pipefail
set -a; . /etc/platinum/control-plane.env; set +a
copied=0; same=0
while IFS=$'\t' read -r key _; do
  [[ "$key" =~ ^[a-z0-9_.]+$ ]] || { echo "config: refusing odd key '$key'"; exit 1; }
done < /tmp/lane-roll-prod-config.tsv
while IFS=$'\t' read -r key val; do
  [ -n "$key" ] || continue
  cur=$(echo "select value::text from app_config where key = '$key'" | /root/lane-roll-q.sh)
  if [ "$cur" = "$val" ]; then same=$((same + 1)); continue; fi
  printf '{"value":%s}' "$val" > /tmp/lane-roll-cfg.json
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$ADMIN_TOKEN" \
    | curl -sS -K - -o /tmp/lane-roll-cfg.out -w '%{http_code}' -X PUT -H 'Content-Type: application/json' \
        --data-binary @/tmp/lane-roll-cfg.json "http://127.0.0.1:3000/internal/admin/config/$key")
  [ "$code" = 200 ] || { echo "config: PUT $key -> HTTP $code $(head -c 300 /tmp/lane-roll-cfg.out)"; exit 1; }
  echo "config: copied $key: ${cur:-<code default>} -> $(printf '%s' "$val" | cut -c1-120)"
  copied=$((copied + 1))
done < /tmp/lane-roll-prod-config.tsv
prod_keys=$(cut -f1 /tmp/lane-roll-prod-config.tsv | sed "s/.*/'&'/" | paste -sd, -)
lane_only=$(echo "select string_agg(key || '=' || left(value::text, 40), '; ' order by key) from app_config
  where (key like 'limits.%' or key like 'placement.%' or key like 'overcommit.%' or key like 'create.%' or key like 'backup.%')
    and key not in ('limits.org_overrides', 'placement.regions') and key <> all(array[$prod_keys])" | /root/lane-roll-q.sh)
echo "config: $same already equal, $copied copied; lane-only keys (left as they are): ${lane_only:-none}"
rm -f /tmp/lane-roll-cfg.json /tmp/lane-roll-cfg.out /tmp/lane-roll-prod-config.tsv
CFG

# ── 3. hosts, one at a time ─────────────────────────────────────────────────
mkdir -p "$D/bin"
{ echo "Host ${LANE_HOSTS[*]}"; echo "  User ubuntu"; echo "  IdentityFile $HOST_KEY"; echo "  IdentitiesOnly yes"
  echo "  BatchMode yes"; echo "  ConnectTimeout 15"; } > "$D/ssh_config"
printf '#!/bin/sh\nexec /usr/bin/ssh -F %s "$@"\n' "$D/ssh_config" > "$D/bin/ssh"
printf '#!/bin/sh\nexec /usr/bin/scp -F %s "$@"\n' "$D/ssh_config" > "$D/bin/scp"
chmod +x "$D/bin/ssh" "$D/bin/scp"
export PATH="$D/bin:$PATH"
# The tree is a git archive, not a checkout: never let git find an unrelated parent repository.
export GIT_CEILING_DIRECTORIES=$D
CH_SHA=$(cat "$D/ch.sha256")
want_invm=$(sha256sum "$T/dist/invm-agent" | cut -c1-12)
want_ka=$(sha256sum "$T/dist/pt-ka" | cut -c1-12)
want_vol=$(sha256sum "$T/dist/pt-volfs" | cut -c1-12)
hostrow() { echo "select id, state, agent_version, round(extract(epoch from now() - last_heartbeat)) from hosts where public_ip = '$1'" | cpq; }
for ip in "${LANE_HOSTS[@]}"; do
  log "host $ip: before: $(hostrow "$ip"); CH $(ssh "$ip" 'sha256sum /usr/local/bin/cloud-hypervisor | cut -c1-12')"
  if ! bash "$T/infra/deploy-ch.sh" patched "$ip" "$D/cloud-hypervisor" 2>&1 | sed 's/^/    /'; then
    die "deploy-ch.sh patched failed on $ip"
  fi
  if ! ( cd "$T" && PT_EXPECT_CONTROL_PLANE_URL=$CP_URL bash infra/deploy-hosts.sh "$ip" ) 2>&1 | sed 's/^/    /'; then
    die "deploy-hosts.sh failed on $ip (the gate output is above)"
  fi
  bash "$T/infra/deploy-ch.sh" verify "$ip" 2>&1 | sed 's/^/    /' || true
  got=$(ssh "$ip" "sha256sum /usr/local/bin/cloud-hypervisor | cut -c1-64
    strings /usr/local/bin/host-agent | grep -oE 'git:[0-9a-f]{12}(-dirty)?' | awk 'NR == 1 { f = \$0 } END { print f }'
    sudo -n sha256sum /var/platinum/data/builds/invm-agent /var/platinum/data/builds/pt-ka /usr/local/bin/pt-volfs | cut -c1-12" | tr '\n' ' ')
  set -- $got
  [ "$1" = "$CH_SHA" ] || die "$ip runs CH ${1:0:12}, not ${CH_SHA:0:12}"
  [ "$2" = "$WANT" ] || die "$ip has host-agent ${2:-none}, not $WANT"
  [ "$3 $4 $5" = "$want_invm $want_ka $want_vol" ] || die "$ip helper binaries $3 $4 $5 != $want_invm $want_ka $want_vol"
  row=""
  for _ in $(seq 1 60); do
    row=$(hostrow "$ip")
    IFS='|' read -r _id st av hb <<< "$row"
    [ "$st" = ready ] && [ "$av" = "$WANT" ] && [ "${hb:-99}" -lt 20 ] && break
    sleep 3
  done
  IFS='|' read -r _id st av hb <<< "$row"
  [ "$st" = ready ] && [ "$av" = "$WANT" ] && [ "${hb:-99}" -lt 20 ] || die "$ip not ready on $WANT in the lane CP: $row"
  log "host $ip: after: $row; CH ${CH_SHA:0:12}; invm-agent $want_invm pt-ka $want_ka pt-volfs $want_vol"
done

log "lane: CP $pub; hosts: $(echo "select string_agg(public_ip || ' ' || state || ' ' || agent_version, '; ' order by public_ip) from hosts" | cpq)"
echo "PASS roll $CP_WANT" > "$D/status"

# ── 4. proof, same lock ─────────────────────────────────────────────────────
if [ "$PROOF" = 1 ]; then
  log "proof: giga correctness (light, --parallel 2)"
  gr=0
  ( cd /opt/giga && python3 giga.py run --target lane --only correctness --cost light --parallel 2 \
      --out "/var/lib/giga/lane-roll-$SHA12.jsonl" --label "lane-roll-$SHA12" ) > "$D/giga.log" 2>&1 || gr=$?
  grep -E '^(FAIL|ERROR)' "$D/giga.log" | cut -c1-220 | sed 's/^/    /' || true
  gsum=$(grep -E ' run [0-9T]+-[0-9a-f]+ .*pass' "$D/giga.log" | tail -1 || true)
  log "proof: $gsum"
  log "proof: ch_round --lane (3 local + 2 remote resumes per host)"
  cr=0; python3 -I "$D/ch_round.py" --lane --local 3 --remote 2 --alive 30 --out "$D/ch_round.json" > "$D/ch_round.log" 2>&1 || cr=$?
  sed 's/^/    /' "$D/ch_round.log" | tail -8
  if [ "$gr" -ne 0 ] || [ "$cr" -ne 0 ]; then
    echo "FAIL proof $CP_WANT; giga exit $gr; ch_round exit $cr" > "$D/status"
    log "$(cat "$D/status")"
    exit 1
  fi
  echo "PASS roll $CP_WANT; giga: ${gsum#*: }; ch_round: PASS" > "$D/status"
fi
log "$(cat "$D/status")"
REMOTE
chmod +x "$B/remote.sh"
if [ "$PREPARE" = 1 ]; then
  log "prepared (lane untouched): $B"; ls -l "$B" "$B/dist"; exit 0
fi

R=/root/lane-roll/$SHA12
bench "systemctl is-active --quiet lane-roll-$SHA12" && die "lane-roll-$SHA12 is already running on the bench CP"
bench "mkdir -p /root/lane-roll && mkdir $R && mkdir $R/dist"
scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$B/tree.tar" "$B/remote.sh" "$B/ch_round.py" "$B/cloud-hypervisor" \
  "$B/ch.sha256" "$B/prod-config.tsv" "$B/ledger.seed" "$BENCH:$R/"
scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$B"/dist/* "$BENCH:$R/dist/"
log "bundle on $BENCH:$R; waiting for the lane lock (up to ${LOCK_WAIT}s), then rolling"
bench "systemd-run --quiet --collect --unit lane-roll-$SHA12 -p WorkingDirectory=$R \
  -p StandardOutput=append:$R/roll.log -p StandardError=append:$R/roll.log \
  /usr/local/bin/lane-run lane-roll-$SHA12 --wait $LOCK_WAIT -- /bin/bash $R/remote.sh $SHA $PROOF"
# Follow until the unit's main process (lane-run) exits. MainPID 0 = already over: print the log once.
bench "pid=\$(systemctl show -p MainPID --value lane-roll-$SHA12 2>/dev/null); touch $R/roll.log
  if [ \"\${pid:-0}\" -gt 0 ]; then tail -n +1 -F --pid=\$pid $R/roll.log 2>/dev/null; else cat $R/roll.log; fi" || true
st=$(bench "cat $R/status 2>/dev/null" || true)
echo "${st:-FAIL no verdict (lock wait timed out, or the unit was killed): see $R/roll.log}"
case "$st" in PASS*) exit 0 ;; *) exit 1 ;; esac
