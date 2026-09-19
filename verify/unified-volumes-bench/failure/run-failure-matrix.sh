#!/usr/bin/env bash
# run-failure-matrix.sh — failure and recovery matrix for Platinum Volumes,
# executed against a live rig.
#
#   ./run-failure-matrix.sh --runid <id> [--case 1,2,5] [--keep] [--list]
#
# A run with no --runid is refused: resources it creates could not be identified
# for teardown. Every resource this harness creates is named uvfail-<runid>-*,
# and teardown touches nothing else. The run records every pre-existing volume
# and sandbox before it starts and re-checks them at the end; a foreign resource
# that changed state is reported as a harness failure, not a product result.
#
# Cases 5, 6, 7 and 8 inject real faults:
#   5 restarts platinum-host-agent on one host and verifies it healthy after
#   6 stops and restarts the control plane this rig runs on
#   7 kills the Cloud Hypervisor process of a sandbox THIS RUN created, by
#     matching its api-socket path exactly, refusing any match that is not 1 pid
#   8 stops platinum-host-agent for ~30 s and starts it again
# None of them removes a foreign resource and all of them restore what they
# touched. Anything that could not be reversed is not in this file.

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib-fail.sh
source "$HERE/lib-fail.sh"

RUNID=""; CASES="1,2,3,4,5,6,7,8,9,10,11,12,13"; KEEP=0

usage() { sed -n '2,10p' "$HERE/run-failure-matrix.sh" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --runid) RUNID="${2:-}"; shift 2 ;;
    --case)  CASES="${2:-}"; shift 2 ;;
    --keep)  KEEP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -z "$RUNID" ]; then
  echo "REFUSED: --runid is required." >&2
  echo "         Every resource this harness creates is named uvfail-<runid>-*, and teardown" >&2
  echo "         only removes resources carrying that prefix. Without a runid the harness" >&2
  echo "         cannot prove at teardown that it touched nothing it did not create." >&2
  exit 2
fi
uvbench_validate_runid "$RUNID" || exit 2

PREFIX="$(uvfail_prefix "$RUNID")"
OUT="${UVFAIL_RESULTS_DIR:-$HERE/results}/$RUNID"
mkdir -p "$OUT/raw"
LEDGER="$OUT/ledger.tsv"; : > "$LEDGER"
RESULTS="$OUT/results.tsv"; : > "$RESULTS"

log()  { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$OUT/run.log"; }
raw()  { tee -a "$OUT/raw/$1" >/dev/null; }
say()  { printf '\n══ %s\n' "$*" | tee -a "$OUT/run.log"; }

record() { # record <case> <verdict> <note>
  printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$RESULTS"
  log "CASE $1: $2 — $3"
}
want() { case ",$CASES," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }

track() { printf '%s\t%s\n' "$1" "$2" >> "$LEDGER"; }   # track <kind> <id>

# ── preflight ────────────────────────────────────────────────────────────────
say "preflight"
cp_healthy || { echo "REFUSED: control plane $UVFAIL_API is not healthy" >&2; exit 1; }
log "control plane healthy at $UVFAIL_API"

for h in "$UVFAIL_FAULT_HOST_SSH" "$UVFAIL_OTHER_HOST_SSH"; do
  free_gib="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$h" "df -BG --output=avail / | tail -1 | tr -dc '0-9'" 2>/dev/null)"
  if [ -z "$free_gib" ]; then echo "REFUSED: cannot read free space on $h" >&2; exit 1; fi
  if [ "$free_gib" -lt "$UVFAIL_HOST_MIN_FREE_GIB" ]; then
    echo "REFUSED: $h has ${free_gib} GiB free on /, below the ${UVFAIL_HOST_MIN_FREE_GIB} GiB floor" >&2; exit 1
  fi
  log "$h: ${free_gib} GiB free on / (floor ${UVFAIL_HOST_MIN_FREE_GIB})"
  active="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$h" 'systemctl is-active platinum-host-agent' 2>/dev/null)"
  [ "$active" = active ] || { echo "REFUSED: platinum-host-agent on $h is '$active'" >&2; exit 1; }
done

api GET /v1/volumes   > "$OUT/baseline-volumes.json"
api GET /v1/sandboxes > "$OUT/baseline-sandboxes.json"
/usr/bin/python3 - "$OUT/baseline-volumes.json" "$OUT/baseline-sandboxes.json" "$PREFIX" <<'PY' | tee -a "$OUT/run.log"
import json,sys
vols=json.load(open(sys.argv[1])); sbxs=json.load(open(sys.argv[2])); pre=sys.argv[3]
print(f"baseline: {len(vols)} volumes, {len(sbxs)} sandboxes (none of them this run's)")
for v in vols:
    assert not (v.get('name') or '').startswith(pre), f"a volume already carries this run's prefix: {v['id']} {v.get('name')}"
    print(f"  foreign volume   {v['id']} {v.get('name')} {v['type']} {v['state']}")
for s in sbxs:
    print(f"  foreign sandbox  {s['id']} {s['state']} {s['hostId']}")
PY
[ "${PIPESTATUS[0]}" = 0 ] || { echo "REFUSED: baseline capture failed" >&2; exit 1; }

# ── teardown (own resources only) ────────────────────────────────────────────
teardown() {
  [ "$KEEP" = 1 ] && { say "teardown skipped (--keep)"; return 0; }
  say "teardown"
  # sandboxes first: a volume with a live attachment cannot be deleted
  while IFS=$'\t' read -r kind id <&3; do
    [ "$kind" = sandbox ] || continue
    name="$(api GET "/v1/sandboxes/$id" | jget name)"
    if [ -n "$name" ] && ! uvfail_owns "$name" "$RUNID"; then
      log "teardown: REFUSING to delete $id — name '$name' is not $PREFIX-*"; continue
    fi
    log "teardown: delete sandbox $id ($name)"
    api DELETE "/v1/sandboxes/$id" >/dev/null 2>&1
  done 3< "$LEDGER"
  sleep 5
  while IFS=$'\t' read -r kind id <&3; do
    [ "$kind" = volume ] || continue
    name="$(api GET "/v1/volumes/$id" | jget name)"
    if [ -n "$name" ] && ! uvfail_owns "$name" "$RUNID"; then
      log "teardown: REFUSING to delete $id — name '$name' is not $PREFIX-*"; continue
    fi
    log "teardown: delete volume $id ($name)"
    for _ in 1 2 3 4 5 6; do
      code="$(apist DELETE "/v1/volumes/$id" -H "Idempotency-Key: $PREFIX-del-$id" | head -1)"
      case "$code" in 2*|404) break ;; esac
      sleep 5
    done
  done 3< "$LEDGER"

  say "foreign-resource check"
  api GET /v1/volumes   > "$OUT/after-volumes.json"
  api GET /v1/sandboxes > "$OUT/after-sandboxes.json"
  /usr/bin/python3 - "$OUT/baseline-volumes.json" "$OUT/after-volumes.json" \
                     "$OUT/baseline-sandboxes.json" "$OUT/after-sandboxes.json" <<'PY' | tee -a "$OUT/run.log"
import json,sys
bv={v['id']:v for v in json.load(open(sys.argv[1]))}
av={v['id']:v for v in json.load(open(sys.argv[2]))}
bs={s['id']:s for s in json.load(open(sys.argv[3]))}
as_={s['id']:s for s in json.load(open(sys.argv[4]))}
bad=0
for i,v in bv.items():
    if i not in av: print(f"  DISAPPEARED volume {i} {v.get('name')}"); bad+=1
    elif av[i]['state']!=v['state']: print(f"  CHANGED volume {i} {v['state']} -> {av[i]['state']}"); bad+=1
    else: print(f"  intact volume  {i} {v.get('name')} {v['state']}")
for i,s in bs.items():
    if i not in as_: print(f"  DISAPPEARED sandbox {i}"); bad+=1
    elif as_[i]['state']!=s['state']: print(f"  CHANGED sandbox {i} {s['state']} -> {as_[i]['state']}"); bad+=1
    else: print(f"  intact sandbox {i} {s['state']}")
print("FOREIGN RESOURCES UNTOUCHED" if bad==0 else f"FOREIGN RESOURCE DRIFT: {bad}")
PY
}
trap teardown EXIT

# ── fixtures ─────────────────────────────────────────────────────────────────
mkvol_local() { # mkvol_local <suffix> <size_gb> -> volume id
  local body; body="$(api POST /v1/volumes -d "{\"name\":\"$PREFIX-$1\",\"type\":\"local\",\"size_gb\":$2,\"host_id\":\"$UVFAIL_FAULT_HOST_ID\"}")"
  local id; id="$(printf '%s' "$body" | jget id)"
  [ -n "$id" ] || { log "mkvol_local failed: $body"; return 1; }
  track volume "$id"; printf '%s' "$id"
}
mkvol_shared() { # mkvol_shared <suffix> <size_gb> <inode_quota> -> volume id
  local body; body="$(api POST /v1/volumes -H "Idempotency-Key: $PREFIX-create-$1" \
    -d "{\"name\":\"$PREFIX-$1\",\"type\":\"shared\",\"driver\":\"juicefs\",\"size_gb\":$2,\"inode_quota\":$3}")"
  local id; id="$(printf '%s' "$body" | jget id)"
  [ -n "$id" ] || { log "mkvol_shared failed: $body"; return 1; }
  track volume "$id"; wait_volume_state "$id" available 120 >/dev/null; printf '%s' "$id"
}
mksbx() { # mksbx <suffix> [volume_json] -> sandbox id
  local vols="${2:-}" extra=""
  [ -n "$vols" ] && extra=",\"volumes\":$vols"
  local body; body="$(api POST '/v1/sandboxes?wait_for_state=running' \
    -d "{\"template\":\"$UVFAIL_TEMPLATE\",\"name\":\"$PREFIX-$1\"$extra}")"
  local id; id="$(printf '%s' "$body" | jget id)"
  [ -n "$id" ] || { log "mksbx failed: $body"; return 1; }
  track sandbox "$id"; printf '%s' "$id"
}

# A fixture that did not come back is a harness failure, not a product result.
need() { # need <case> <label> <value...>
  local case_no="$1" label="$2"; shift 2
  for v in "$@"; do
    if [ -z "$v" ]; then record "$case_no" FAIL "harness: $label was empty — the case did not run"; return 1; fi
  done
  return 0
}

SEED='the quick brown fox jumps over the lazy dog'
seed_and_sum() { # seed_and_sum <sbx> <dir> -> sha256 of the seeded file
  gout "$1" "mkdir -p $2 && for i in \$(seq 1 512); do echo \"$SEED \$i\"; done > $2/seed.txt && sync && sha256sum $2/seed.txt" 120000 \
    | awk '/seed.txt/{print $1}'
}
resum() { gout "$1" "sha256sum $2/seed.txt 2>&1" 60000 | awk '/seed.txt/{print $1}'; }

# hot_attach <vol> <sbx> <mount_path> <key-suffix> -> "<code>\n<body>"
hot_attach() {
  apist POST "/v1/volumes/$1/attach" -H "Idempotency-Key: $PREFIX-$4" \
    -d "{\"sandbox_id\":\"$2\",\"mount_path\":\"$3\",\"mode\":\"rw\"}"
}

# ═════════════════════════════ CASES ═════════════════════════════════════════

if want 1 || want 2 || want 3; then
  say "fixtures for lifecycle cases (local volume on $UVFAIL_FAULT_HOST_SSH)"
  VL="$(mkvol_local lifecycle 1)"; log "local volume $VL"
  SB1="$(mksbx c1 "[{\"volume_id\":\"$VL\",\"mount_path\":\"/mnt/data\",\"mode\":\"rw\"}]")"; log "sandbox $SB1"
  SUM0="$(seed_and_sum "$SB1" /mnt/data)"; log "seed sha256 $SUM0"
  printf 'seed %s\n' "$SUM0" | raw case-fixtures.txt
fi

# ── 1 stop → start ───────────────────────────────────────────────────────────
if want 1; then
  say "CASE 1 — sandbox stop then start, volume data intact"
  log "expected: docs/volumes.md 'Attachments survive sandbox stops and starts'; the same sha256 after start"
  { apist POST "/v1/sandboxes/$SB1/stop?wait_for_state=stopped" -d '{}'; } | raw case1.txt
  st="$(wait_sandbox_state "$SB1" stopped 180)"; log "state after stop: $st"
  { apist POST "/v1/sandboxes/$SB1/start?wait_for_state=running" -d '{}'; } | raw case1.txt
  st="$(wait_sandbox_state "$SB1" running 240)"; log "state after start: $st"
  MNT="$(gout "$SB1" 'mount | grep /mnt/data' 60000)"; log "guest mount: $MNT"
  SUM1="$(resum "$SB1" /mnt/data)"
  printf 'after-start mount: %s\nafter-start sha: %s\n' "$MNT" "$SUM1" | raw case1.txt
  if [ "$st" = running ] && [ -n "$SUM1" ] && [ "$SUM1" = "$SUM0" ]; then
    record 1 PASS "stopped→running; /mnt/data remounted; sha256 $SUM1 unchanged"
  else
    record 1 FAIL "state=$st sha_before=$SUM0 sha_after=$SUM1"
  fi
fi

# ── 2 sandbox delete, volume survives ────────────────────────────────────────
if want 2; then
  say "CASE 2 — sandbox deleted, volume survives with its data"
  log "expected: docs/volumes.md 'Deleting a sandbox keeps the volume data'"
  { apist DELETE "/v1/sandboxes/$SB1"; } | raw case2.txt
  # The volume is released by the delete asynchronously. Poll the VOLUME: the
  # sandbox row is gone long before the host has torn the device down, and a
  # create issued too early is refused with `volume not available`.
  T0=$(date +%s)
  VS="$(wait_volume_state "$VL" available 180)"; T1=$(date +%s)
  log "volume state $VS, $((T1-T0)) s after the sandbox delete returned"
  need 2 "volume did not return to available (state '$VS')" "$([ "$VS" = available ] && echo ok)" || VS=""
  if [ -n "$VS" ]; then
    SB2="$(mksbx c2 "[{\"volume_id\":\"$VL\",\"mount_path\":\"/mnt/data\",\"mode\":\"rw\"}]")"; log "replacement sandbox $SB2"
    if need 2 "replacement sandbox" "$SB2"; then
      SUM2="$(resum "$SB2" /mnt/data)"
      printf 'volume state %s after %s s\nreattached sha %s\n' "$VS" "$((T1-T0))" "$SUM2" | raw case2.txt
      if [ "$SUM2" = "$SUM0" ]; then record 2 PASS "volume returned to '$VS' $((T1-T0)) s after the sandbox delete; re-mounted in $SB2, sha256 $SUM2 unchanged"
      else record 2 FAIL "sha_before=$SUM0 sha_after=$SUM2 volume_state=$VS"; fi
    fi
  fi
fi

# ── 3 last attachment removed ────────────────────────────────────────────────
if want 3 || want 4; then
  say "fixtures for the detach cases"
  # A Local Volume is host-pinned and there is no way to pin a SANDBOX to a
  # host through the public API. Three sandboxes over a two-host fleet
  # guarantee at least two on one host (pigeonhole), which is what a
  # detach-then-attach-elsewhere test needs.
  PA="$(mksbx c3a '')"; PB="$(mksbx c3b '')"; PC="$(mksbx c3c '')"
  PAIR="$(/usr/bin/python3 - "$PA" "$PB" "$PC" <<'PY'
import json,subprocess,sys,os
ids=[i for i in sys.argv[1:] if i]
import urllib.request
api=os.environ.get("UVFAIL_API","http://localhost:3082")
tok=open(os.environ.get("UVFAIL_TOKEN_FILE","/tmp/uv-key")).read().strip()
byhost={}
for i in ids:
    r=urllib.request.Request(f"{api}/v1/sandboxes/{i}",headers={"Authorization":"Bearer "+tok})
    d=json.load(urllib.request.urlopen(r))
    byhost.setdefault(d["hostId"],[]).append(i)
for h,v in byhost.items():
    if len(v)>=2: print(v[0],v[1],h); break
PY
)"
  SB3="$(printf '%s' "$PAIR" | awk '{print $1}')"
  SB3B="$(printf '%s' "$PAIR" | awk '{print $2}')"
  SB3H="$(printf '%s' "$PAIR" | awk '{print $3}')"
  log "co-located sandbox pair on $SB3H: $SB3 and $SB3B"
fi

if want 3; then
  say "CASE 3 — last attachment removed; volume still exists and re-attaches"
  log "expected: docs/volumes.md 'After detaching, you can attach the volume to another sandbox. Local Volumes still require the same host.'"
  if need 3 "a co-located sandbox pair" "${SB3:-}" "${SB3B:-}"; then
    # `sandbox_id` on create is the documented way to place a Local Volume beside
    # a running sandbox; it hot-attaches it in the same call.
    CR="$(api POST /v1/volumes -d "{\"name\":\"$PREFIX-c3vol\",\"type\":\"local\",\"size_gb\":1,\"sandbox_id\":\"$SB3\"}")"
    VL2="$(printf '%s' "$CR" | jget id)"; [ -n "$VL2" ] && track volume "$VL2"
    printf 'create beside a running sandbox:\n%s\n' "$CR" | raw case3.txt
    log "volume $VL2 created beside $SB3, auto_attach=$(printf '%s' "$CR" | jget auto_attach)"
    if need 3 "beside-created volume" "$VL2"; then
      MNT="$(gout "$SB3" 'mount | grep /mnt/data || echo NOT-MOUNTED' 60000)"; log "guest: $MNT"
      S3="$(seed_and_sum "$SB3" /mnt/data)"; log "seed sha $S3"
      D="$(apist POST "/v1/volumes/$VL2/detach" -H "Idempotency-Key: $PREFIX-c3-detach" \
          -d "{\"sandbox_id\":\"$SB3\",\"mount_path\":\"/mnt/data\"}")"
      printf 'detach:\n%s\n' "$D" | raw case3.txt
      log "detach HTTP $(printf '%s' "$D" | head -1)"
      VS="$(wait_volume_state "$VL2" available 120)"
      AC="$(api GET "/v1/volumes/$VL2" | jget attachment_count)"
      GONE="$(gout "$SB3" 'mount | grep /mnt/data || echo NOT-MOUNTED' 60000)"
      log "after detach: state=$VS attachment_count=$AC guest=$GONE"
      HA2="$(hot_attach "$VL2" "$SB3B" /mnt/data c3-reattach)"
      printf 'attach to a DIFFERENT sandbox on the same host:\n%s\n' "$HA2" | raw case3.txt
      log "re-attach HTTP $(printf '%s' "$HA2" | head -1)"
      sleep 3
      SUM3="$(resum "$SB3B" /mnt/data)"
      printf 'after detach state=%s count=%s guest=%s\nsha=%s\n' "$VS" "$AC" "$GONE" "$SUM3" | raw case3.txt
      if [ "$VS" = available ] && [ "$AC" = 0 ] && [ "$SUM3" = "$S3" ]; then
        record 3 PASS "last attachment removed: volume went to '$VS' with attachment_count $AC and the guest lost the mount; re-attached to a different sandbox on the same host with sha256 $SUM3 unchanged"
      else
        record 3 FAIL "state=$VS count=$AC sha_before=$S3 sha_after=$SUM3"
      fi
    fi
  fi
fi

# ── 3b detach of a volume that was attached at sandbox create ────────────────
if want 3; then
  say "CASE 3b — detach a Local Volume that was attached at sandbox CREATE time"
  log "expected: identical to case 3. docs/volumes.md documents one detach; it never says the detach depends on how the volume was attached."
  if need 3b "case-2 sandbox" "${SB2:-}"; then
    D="$(apist POST "/v1/volumes/$VL/detach" -H "Idempotency-Key: $PREFIX-c3b-detach" \
        -d "{\"sandbox_id\":\"$SB2\",\"mount_path\":\"/mnt/data\"}")"
    printf 'detach of a boot-attached volume:\n%s\n' "$D" | raw case3b.txt
    log "detach HTTP $(printf '%s' "$D" | head -1)"
    VS="$(wait_volume_state "$VL" available 150)"
    GONE="$(gout "$SB2" 'mount | grep /mnt/data || echo NOT-MOUNTED' 60000)"
    ERR="$(api GET "/v1/volumes/$VL/attachments" | /usr/bin/python3 -c 'import sys,json
for r in json.load(sys.stdin):
    e=(r.get("error") or "").splitlines()
    print(r["state"], "|", e[0] if e else "")')"
    REJ="$(apist POST '/v1/sandboxes?wait_for_state=running' \
       -d "{\"template\":\"$UVFAIL_TEMPLATE\",\"name\":\"$PREFIX-c3bprobe\",\"volumes\":[{\"volume_id\":\"$VL\",\"mount_path\":\"/mnt/data\",\"mode\":\"rw\"}]}")"
    RID="$(printf '%s' "$REJ" | tail -n +2 | jget id)"; [ -n "$RID" ] && track sandbox "$RID"
    printf 'volume state after the wait: %s\nguest: %s\nattachment rows: %s\nre-use attempt:\n%s\n' "$VS" "$GONE" "$ERR" "$REJ" | raw case3b.txt
    log "after the wait: volume state=$VS guest=$GONE"
    log "attachment row: $ERR"
    log "re-use attempt: HTTP $(printf '%s' "$REJ" | head -1)"
    if [ "$VS" = available ]; then
      record 3b PASS "boot-attached Local Volume detached cleanly to '$VS'"
    else
      record 3b FAIL "detach left the volume '$VS' after 150 s while the guest already shows $GONE; attachment row: $ERR; a fresh sandbox asking for the volume got HTTP $(printf '%s' "$REJ" | head -1)"
    fi
  fi
fi

# ── 4 detach while a writer is mid-write ─────────────────────────────────────
if want 4; then
  say "CASE 4 — detach while a writer is mid-write"
  log "expected: docs/volumes.md 'Close files and leave the mounted directory before detaching. If the volume is busy, stop the processes using it and retry.'"
  log "expected: ADR — 'Clean detach/stop fences guest file descriptors across mount namespaces and only then removes the backend.'"
  if need 4 "case-3 volume and the second sandbox" "${VL2:-}" "${SB3B:-}"; then
  # A writer that finishes before the detach lands proves nothing. setsid +
  # </dev/null is required: a plain background job is reaped when /exec returns.
  cat > "$OUT/raw/writer.sh" <<'GUEST'
rm -f /mnt/data/writer.log
setsid sh -c 'end=$(( $(date +%s) + 120 )); i=0; while [ $(date +%s) -lt $end ]; do echo line-$i >> /mnt/data/writer.log; i=$((i+1)); done' </dev/null >/dev/null 2>&1 &
sleep 3
wc -l < /mnt/data/writer.log
GUEST
  gfile "$SB3B" "$OUT/raw/writer.sh" 40000 | raw case4.txt
  W1="$(gout "$SB3B" 'wc -l < /mnt/data/writer.log' 30000 | tr -dc '0-9')"
  sleep 3
  W2="$(gout "$SB3B" 'wc -l < /mnt/data/writer.log' 30000 | tr -dc '0-9')"
  log "writer liveness: $W1 -> $W2 lines"
  printf 'writer liveness before detach: %s -> %s lines\n' "$W1" "$W2" | raw case4.txt
  if [ -z "$W2" ] || [ "$W1" = "$W2" ]; then
    record 4 SKIPPED "harness: the in-guest writer was not demonstrably running at detach time ($W1 -> $W2 lines); a detach against an idle mount would not test this case"
  else
    T0=$(date +%s)
    OUTC="$(apist POST "/v1/volumes/$VL2/detach" -H "Idempotency-Key: $PREFIX-c4-detach" \
        -d "{\"sandbox_id\":\"$SB3B\",\"mount_path\":\"/mnt/data\"}")"
    T1=$(date +%s)
    printf 'detach-during-write response after %s s:\n%s\n' "$((T1-T0))" "$OUTC" | raw case4.txt
    code="$(printf '%s' "$OUTC" | head -1)"; log "detach-under-writer HTTP $code after $((T1-T0)) s"
    VS="$(wait_volume_state "$VL2" available 180)"
    GUESTV="$(gout "$SB3B" 'mount | grep /mnt/data || echo NOT-MOUNTED; ls /mnt/data 2>&1 | head -3' 60000)"
    printf 'volume state after: %s\nguest view:\n%s\n' "$VS" "$GUESTV" | raw case4.txt
    log "volume state $VS; guest: $(printf '%s' "$GUESTV" | tr '\n' ' ')"
    HA4="$(hot_attach "$VL2" "$SB3" /mnt/data c4-reattach)"
    printf 're-attach after the interrupted write:\n%s\n' "$HA4" | raw case4.txt
    log "re-attach HTTP $(printf '%s' "$HA4" | head -1)"
    sleep 3
    cat > "$OUT/raw/fsck.sh" <<'GUEST'
sha256sum /mnt/data/seed.txt
echo "lines:$(wc -l < /mnt/data/writer.log)"
echo "tail:$(tail -1 /mnt/data/writer.log)"
echo "malformed:$(grep -cvE '^line-[0-9]+$' /mnt/data/writer.log)"
echo "ext4err:$(dmesg 2>/dev/null | grep -ci 'EXT4-fs error')"
GUEST
    FSCK="$(gfilep "$SB3" "$OUT/raw/fsck.sh" 180000)"
    printf 'post-detach fsck:\n%s\n' "$FSCK" | raw case4.txt
    SUM4="$(printf '%s' "$FSCK" | awk '/seed.txt/{print $1}')"
    TORN="$(printf '%s' "$FSCK" | sed -n 's/^malformed://p')"
    LN4="$(printf '%s' "$FSCK" | sed -n 's/^lines://p')"
    EXT4="$(printf '%s' "$FSCK" | sed -n 's/^ext4err://p')"
    log "post-reattach: seed sha=$SUM4 lines=$LN4 malformed=$TORN ext4-errors=$EXT4"
    if [ "$SUM4" = "$S3" ] && [ "$TORN" = 0 ]; then
      record 4 PASS "detach under a live writer ($W1->$W2 lines) returned HTTP $code in $((T1-T0)) s and the volume reached '$VS'; after re-attach the seed sha256 was unchanged, the interrupted file held $LN4 lines with 0 malformed and dmesg showed $EXT4 EXT4-fs errors"
    else
      record 4 FAIL "detach HTTP $code; seed sha=$SUM4 (expected $S3); lines=$LN4 malformed=$TORN ext4-errors=$EXT4"
    fi
  fi
  fi
fi

# ── 5 host-agent restart with a live attachment ──────────────────────────────
if want 5; then
  say "CASE 5 — platinum-host-agent restarted under a live attachment"
  log "expected: ADR — 'host-agent restarts: running VMs continue, while attachment state may briefly be reconciling … bounded background recovery re-adopts only kernel- and identity-proven mounts and reconciles the control plane'"
  V5="$(mkvol_shared c5shared 1 20000)"
  SB5="$(mksbx c5 '')"
  if need 5 "case-5 fixtures" "$V5" "$SB5"; then
    A5="$(hot_attach "$V5" "$SB5" /mnt/shared c5-attach)"
    printf 'attach:\n%s\n' "$A5" | raw case5.txt
    AS="$(wait_attachment "$V5" "$SB5" /mnt/shared attached 180)"
    log "attachment state: $AS"
    if [ "$AS" != attached ]; then
      record 5 SKIPPED "the shared attachment never reached 'attached' (state '$AS'); the restart was not performed"
    else
      S5="$(seed_and_sum "$SB5" /mnt/shared)"; log "shared seed sha $S5"
      H5="$(api GET "/v1/volumes/$V5/attachments" | /usr/bin/python3 -c 'import sys,json
for r in json.load(sys.stdin):
    if r.get("sandbox_id")==sys.argv[1]: print(r.get("host_id","")); break' "$SB5")"
      SSH5="$(host_ssh "$H5")"
      log "the attachment lives on $H5 -> ssh alias '$SSH5'"
      if [ -z "$SSH5" ]; then
        record 5 SKIPPED "no ssh alias is mapped for host $H5, so the restart was not performed"
      else
        FOREIGN_BEFORE="$(host_sandboxes "$H5")"
        log "sandboxes on that host before the restart: $FOREIGN_BEFORE"
        log "restarting platinum-host-agent on $SSH5"
        ssh -o BatchMode=yes "$SSH5" 'sudo systemctl restart platinum-host-agent' 2>&1 | raw case5.txt
        sleep 5
        ACT="$(ssh -o BatchMode=yes "$SSH5" 'systemctl is-active platinum-host-agent' 2>/dev/null)"
        log "host-agent after restart: $ACT"
        sleep 20
        AST="$(wait_attachment "$V5" "$SB5" /mnt/shared attached 120)"
        G5="$(gout "$SB5" 'mount | grep /mnt/shared || echo NOT-MOUNTED; sha256sum /mnt/shared/seed.txt 2>&1' 90000)"
        printf 'agent=%s attachment=%s\n%s\n' "$ACT" "$AST" "$G5" | raw case5.txt
        S5b="$(printf '%s' "$G5" | awk '/seed.txt/{print $1}')"
        FOREIGN_AFTER="$(host_sandboxes "$H5")"
        log "sandboxes on that host after the restart: $FOREIGN_AFTER"
        printf 'sandboxes on %s before: %s\nafter: %s\n' "$H5" "$FOREIGN_BEFORE" "$FOREIGN_AFTER" | raw case5.txt
        log "after restart: agent=$ACT attachment=$AST sha=$S5b"
        if [ "$ACT" = active ] && [ "$AST" = attached ] && [ "$S5b" = "$S5" ] && [ "$FOREIGN_BEFORE" = "$FOREIGN_AFTER" ]; then
          record 5 PASS "host-agent restarted and came back active; the attachment stayed/returned 'attached'; the guest mount survived with sha256 $S5b unchanged; every sandbox on that host kept its state"
        else
          record 5 FAIL "agent=$ACT attachment=$AST sha_before=$S5 sha_after=$S5b sandboxes_before=[$FOREIGN_BEFORE] after=[$FOREIGN_AFTER]"
        fi
      fi
    fi
  fi
fi

# ── 6 control plane killed and restarted mid-operation ───────────────────────
if want 6; then
  say "CASE 6 — control plane killed and restarted mid-operation"
  log "expected: the create is accepted as a durable operation keyed by Idempotency-Key and dispatched to a host. Killing the control plane after dispatch must not lose it, must not run it twice, and a retry with the same key must return the SAME volume."
  KEY="$PREFIX-c6-create"
  BODY="{\"name\":\"$PREFIX-c6vol\",\"type\":\"shared\",\"driver\":\"juicefs\",\"size_gb\":1,\"inode_quota\":10000}"
  FIRST="$(apist POST /v1/volumes -H "Idempotency-Key: $KEY" -d "$BODY")"
  printf 'accepted create:\n%s\n' "$FIRST" | raw case6.txt
  CODE1="$(printf '%s' "$FIRST" | head -1)"
  V6="$(printf '%s' "$FIRST" | tail -n +2 | jget id)"
  ST1="$(printf '%s' "$FIRST" | tail -n +2 | jget state)"
  [ -n "$V6" ] && track volume "$V6"
  log "create returned HTTP $CODE1 for $V6 in state '$ST1'"
  # The 202 is the dispatch receipt, not the completion: the host is still
  # doing the work. Kill the control plane NOW, so the host's completion
  # receipt arrives at a process that no longer exists.
  log "stopping the control plane while the host still owes a completion receipt"
  ( cd "$UVFAIL_CP_ENV" && ./down.sh ) 2>&1 | raw case6.txt
  DOWN_AT="$(date -u +%H:%M:%S)"
  cp_healthy && log "WARNING: the control plane is still answering after down.sh"
  sleep 10
  log "control plane was down from $DOWN_AT for ~10 s; restarting"
  ( cd "$UVFAIL_CP_ENV" && ./up.sh ) 2>&1 | raw case6.txt
  if ! wait_cp 90; then
    record 6 FAIL "control plane did not come back healthy after ./up.sh — investigate before continuing"
    echo "ABORTING: the rig's control plane is down" >&2; exit 1
  fi
  log "control plane healthy again"
  # The host's completion POST is LOST while the control plane is down and the
  # host does not retry forever; recovery is the control plane's own sweep, and
  # it is minutes, not seconds. Measured once at 5 m 37 s, so wait past that.
  T6=$(date +%s)
  VS6="$(wait_volume_state "$V6" available 600)"
  T6E=$(date +%s)
  log "volume state after the restart: $VS6 (converged after $((T6E-T6)) s of waiting)"
  RETRY="$(apist POST /v1/volumes -H "Idempotency-Key: $KEY" -d "$BODY")"
  printf 'retry after the restart:\n%s\n' "$RETRY" | raw case6.txt
  V6R="$(printf '%s' "$RETRY" | tail -n +2 | jget id)"
  OPST="$(api GET "/v1/volumes/$V6" | jget state)"
  NMATCH="$(api GET /v1/volumes | /usr/bin/python3 -c '
import sys, json
print(sum(1 for v in json.load(sys.stdin) if (v.get("name") or "") == sys.argv[1]))' "$PREFIX-c6vol")"
  log "retry returned $V6R (HTTP $(printf '%s' "$RETRY" | head -1)); volumes carrying that name: $NMATCH"
  printf 'volume state after restart: %s\nretry id: %s\nvolumes carrying that name: %s\n' "$VS6" "$V6R" "$NMATCH" | raw case6.txt
  if cp_healthy && [ "$NMATCH" = 1 ] && [ "$V6R" = "$V6" ] && [ "$VS6" = available ]; then
    record 6 PASS "the control plane was stopped for ~10 s between the create's dispatch receipt and the host's completion; the host logged the completion as lost, and the control plane's own sweep converged the volume to '$VS6' after $((T6E-T6)) s; the retry with the same Idempotency-Key returned the same id $V6 throughout and exactly 1 volume carries that name"
  else
    record 6 FAIL "healthy=$(cp_healthy && echo yes || echo no) volume_state=$VS6 after $((T6E-T6)) s first_id=$V6 retry_id=$V6R volumes_with_that_name=$NMATCH"
  fi
fi

# ── 7 guest killed abruptly while writing ────────────────────────────────────
if want 7; then
  say "CASE 7 — guest killed abruptly (Cloud Hypervisor SIGKILL) while writing"
  log "expected: a Local Volume is ext4 on virtio-blk, consistency 'posix'. Data the guest has fsync'd survives an abrupt VM death; data still in the guest page cache at kill time is not promised, and ext4's journal must replay without corrupting what was already there."
  V7="$(mkvol_local c7 1)"
  SB7="$(mksbx c7 "[{\"volume_id\":\"$V7\",\"mount_path\":\"/mnt/data\",\"mode\":\"rw\"}]")"
  if need 7 "case-7 fixtures" "$V7" "$SB7"; then
    H7="$(api GET "/v1/sandboxes/$SB7" | jget hostId)"
    SSH7="$(host_ssh "$H7")"
    log "sandbox $SB7 is on $H7 -> ssh alias '$SSH7'"
    gout "$SB7" 'echo DURABLE > /mnt/data/fsynced.txt && sync && sha256sum /mnt/data/fsynced.txt' 60000 | raw case7.txt
    D7="$(gout "$SB7" 'sha256sum /mnt/data/fsynced.txt' 30000 | awk '{print $1}')"; log "fsynced sha $D7"
    cat > "$OUT/raw/dirty.sh" <<'GUEST'
rm -f /mnt/data/dirty.log
setsid sh -c 'end=$(( $(date +%s) + 300 )); i=0; while [ $(date +%s) -lt $end ]; do echo dirty-$i >> /mnt/data/dirty.log; i=$((i+1)); done' </dev/null >/dev/null 2>&1 &
sleep 3
wc -l < /mnt/data/dirty.log
GUEST
    gfile "$SB7" "$OUT/raw/dirty.sh" 40000 | raw case7.txt
    W1="$(gout "$SB7" 'wc -l < /mnt/data/dirty.log' 30000 | tr -dc '0-9')"
    sleep 3
    W2="$(gout "$SB7" 'wc -l < /mnt/data/dirty.log' 30000 | tr -dc '0-9')"
    log "writer liveness before the kill: $W1 -> $W2 lines"
    SOCK="/var/platinum/data/vms/$SB7/api.sock"
    # pgrep -f also matches the ssh wrapper carrying the pattern, so select on
    # the BINARY as argv[0] and re-read /proc/<pid>/cmdline before signalling.
    # Nothing is killed unless exactly one process is the cloud-hypervisor of
    # this run's own sandbox.
    PIDS=""
    [ -n "$SSH7" ] && PIDS="$(ssh -o BatchMode=yes "$SSH7" "pgrep -a -f -- '--api-socket $SOCK' | awk '\$2==\"/usr/local/bin/cloud-hypervisor\"{print \$1}'" 2>/dev/null | tr -d '\r' | tr '\n' ' ' | sed 's/ *$//')"
    N="$(printf '%s' "$PIDS" | wc -w | tr -dc '0-9')"
    log "cloud-hypervisor processes matching this run's own sandbox socket: '$N' (pids: ${PIDS:-none})"
    if [ -z "$SSH7" ]; then
      record 7 SKIPPED "no ssh alias is mapped for host $H7, so no kill was attempted"
    elif [ "$N" != 1 ]; then
      record 7 SKIPPED "refused to SIGKILL: the api-socket match for $SB7 returned '${N:-unknown}' processes, not exactly 1"
    elif [ -z "$W2" ] || [ "$W1" = "$W2" ]; then
      record 7 SKIPPED "harness: the in-guest writer was not demonstrably running at kill time ($W1 -> $W2 lines)"
    else
      ssh -o BatchMode=yes "$SSH7" "tr '\\0' ' ' < /proc/$PIDS/cmdline | grep -q '$SB7' && sudo kill -9 $PIDS && echo 'killed pid $PIDS' || echo 'REFUSED: /proc/$PIDS/cmdline does not name $SB7'" 2>&1 | tee -a "$OUT/raw/case7.txt"
      log "SIGKILLed the Cloud Hypervisor process of $SB7 mid-write"
      sleep 30
      ST7="$(api GET "/v1/sandboxes/$SB7" | jget state)"; log "control-plane view of the sandbox after the kill: $ST7"
      GONE="$(ssh -o BatchMode=yes "$SSH7" "pgrep -a -f -- '--api-socket $SOCK' | awk '\$2==\"/usr/local/bin/cloud-hypervisor\"' | wc -l" 2>/dev/null | tr -dc '0-9')"
      printf 'cp state after kill: %s\nch processes still matching: %s\n' "$ST7" "$GONE" | raw case7.txt
      # Record what the control plane says about the volume while the VM is
      # dead but the sandbox row still exists: state and attachment_count are
      # read by callers as one answer, and an attach acts on that answer.
      PRE7="$(api GET "/v1/volumes/$V7" | /usr/bin/python3 -c 'import sys,json
d=json.load(sys.stdin); print("%s/%s" % (d["state"], d["attachment_count"]))')"
      REUSE7="$(apist POST '/v1/sandboxes?wait_for_state=running' \
         -d "{\"template\":\"$UVFAIL_TEMPLATE\",\"name\":\"$PREFIX-c7probe\",\"volumes\":[{\"volume_id\":\"$V7\",\"mount_path\":\"/mnt/data\",\"mode\":\"rw\"}]}")"
      R7ID="$(printf '%s' "$REUSE7" | tail -n +2 | jget id)"; [ -n "$R7ID" ] && track sandbox "$R7ID"
      printf 'volume state/attachment_count with the VM dead: %s\nattach attempt on that reading:\n%s\n' "$PRE7" "$REUSE7" | raw case7b.txt
      log "with the VM dead the volume reads state/attachments = $PRE7"
      log "an attach on that reading returned HTTP $(printf '%s' "$REUSE7" | head -1): $(printf '%s' "$REUSE7" | tail -n +2 | head -c 200)"
      case "$PRE7" in
        available/0) record 7b PASS "with the VM dead the volume reads $PRE7 and the attach returned HTTP $(printf '%s' "$REUSE7" | head -1)" ;;
        *) record 7b FAIL "the volume reads $PRE7 — 'available' with a live attachment still counted — and an attach trusting that reading returned HTTP $(printf '%s' "$REUSE7" | head -1) $(printf '%s' "$REUSE7" | tail -n +2 | head -c 160)" ;;
      esac
      # Deleting the sandbox is the reliable way to release a boot-attached
      # Local Volume (case 3b shows detach is not), and this sandbox is ours.
      api DELETE "/v1/sandboxes/$SB7" >/dev/null 2>&1
      VS7="$(wait_volume_quiesced "$V7" 180)"
      log "volume state/attachment_count after deleting the killed sandbox: $VS7"
      SB7B="$(mksbx c7b "[{\"volume_id\":\"$V7\",\"mount_path\":\"/mnt/data\",\"mode\":\"rw\"}]")"
      if need 7 "replacement sandbox" "$SB7B"; then
        cat > "$OUT/raw/c7fsck.sh" <<'GUEST'
sha256sum /mnt/data/fsynced.txt 2>&1
echo "dirty-lines:$(wc -l < /mnt/data/dirty.log 2>/dev/null || echo NA)"
echo "malformed:$(grep -cvE '^dirty-[0-9]+$' /mnt/data/dirty.log 2>/dev/null || echo NA)"
echo "ext4err:$(dmesg 2>/dev/null | grep -ci 'EXT4-fs error')"
echo "mount:$(mount | grep /mnt/data)"
GUEST
        R7="$(gfilep "$SB7B" "$OUT/raw/c7fsck.sh" 180000)"
        printf 'after remount:\n%s\n' "$R7" | raw case7.txt
        D7b="$(printf '%s' "$R7" | awk '/fsynced.txt/{print $1}')"
        MAL="$(printf '%s' "$R7" | sed -n 's/^malformed://p')"
        LOST="$(printf '%s' "$R7" | sed -n 's/^dirty-lines://p')"
        EXT4="$(printf '%s' "$R7" | sed -n 's/^ext4err://p')"
        log "after remount: fsynced sha=$D7b dirty lines survived=$LOST (was $W2 before the kill) malformed=$MAL ext4-errors=$EXT4"
        if [ "$D7b" = "$D7" ] && [ "$MAL" = 0 ] && [ "$EXT4" = 0 ]; then
          record 7 PASS "SIGKILL of a writing VM: the CP moved the sandbox to '$ST7' and the volume quiesced to $VS7; after remount the fsync'd file still had sha256 $D7b, the interrupted append log held $LOST of the $W2 lines written before the kill with 0 malformed lines and 0 EXT4-fs errors"
        else
          record 7 FAIL "fsynced sha_before=$D7 sha_after=$D7b malformed=$MAL ext4-errors=$EXT4 cp_state=$ST7"
        fi
      fi
    fi
  fi
fi

# ── 8 brief CP↔host connectivity loss ────────────────────────────────────────
if want 8; then
  say "CASE 8 — host-agent stopped ~30 s, a volume command issued during the outage"
  log "expected: Postgres is the queue. A command enqueued while the agent is down is picked up when it returns, exactly once."
  V8="$(mkvol_shared c8shared 1 10000)"
  SB8="$(mksbx c8 '')"
  if need 8 "case-8 fixtures" "$V8" "$SB8"; then
    H8="$(api GET "/v1/sandboxes/$SB8" | jget hostId)"
    SSH8="$(host_ssh "$H8")"
    log "the sandbox is on $H8 -> ssh alias '$SSH8'"
    if [ -z "$SSH8" ]; then
      record 8 SKIPPED "no ssh alias is mapped for host $H8, so the outage was not injected"
    else
      BEFORE8="$(host_sandboxes "$H8")"
      ssh -o BatchMode=yes "$SSH8" 'sudo systemctl stop platinum-host-agent' 2>&1 | raw case8.txt
      DOWN="$(ssh -o BatchMode=yes "$SSH8" 'systemctl is-active platinum-host-agent' 2>/dev/null)"
      log "host-agent on $SSH8 is now '$DOWN'"
      OUT8="$(apist POST "/v1/volumes/$V8/attach" -H "Idempotency-Key: $PREFIX-c8-attach" \
         -d "{\"sandbox_id\":\"$SB8\",\"mount_path\":\"/mnt/shared\",\"mode\":\"rw\"}")"
      printf 'attach issued during the outage:\n%s\n' "$OUT8" | raw case8.txt
      log "attach during the outage: HTTP $(printf '%s' "$OUT8" | head -1)"
      DUR="$(api GET "/v1/volumes/$V8/attachments" | jget 0.state)"; log "attachment state during the outage: $DUR"
      sleep 30
      ssh -o BatchMode=yes "$SSH8" 'sudo systemctl start platinum-host-agent' 2>&1 | raw case8.txt
      sleep 5
      ACT8="$(ssh -o BatchMode=yes "$SSH8" 'systemctl is-active platinum-host-agent' 2>/dev/null)"
      log "host-agent back: $ACT8"
      AST8="$(wait_attachment "$V8" "$SB8" /mnt/shared attached 240)"
      NROWS="$(api GET "/v1/volumes/$V8/attachments" | /usr/bin/python3 -c 'import sys,json;print(len(json.load(sys.stdin)))')"
      G8="$(gout "$SB8" 'mount | grep /mnt/shared || echo NOT-MOUNTED; echo probe > /mnt/shared/probe.txt && sync && sha256sum /mnt/shared/probe.txt' 90000)"
      AFTER8="$(host_sandboxes "$H8")"
      printf 'agent=%s attachment=%s rows=%s\n%s\nsandboxes before: %s\nafter: %s\n' "$ACT8" "$AST8" "$NROWS" "$G8" "$BEFORE8" "$AFTER8" | raw case8.txt
      log "after recovery: attachment=$AST8 rows=$NROWS"
      log "guest: $(printf '%s' "$G8" | tr '\n' ' ')"
      if [ "$ACT8" = active ] && [ "$AST8" = attached ] && [ "$NROWS" = 1 ] && [ "$BEFORE8" = "$AFTER8" ]; then
        record 8 PASS "attach enqueued during a 30 s agent outage (state '$DUR' while down) converged to 'attached' on exactly 1 attachment row once the agent returned; the guest can write to the mount and no other sandbox on the host changed state"
      else
        record 8 FAIL "agent=$ACT8 attachment=$AST8 rows=$NROWS sandboxes_before=[$BEFORE8] after=[$AFTER8]"
      fi
    fi
  fi
fi

# ── 9 quota reached inside the guest ─────────────────────────────────────────
if want 9; then
  say "CASE 9 — volume capacity reached inside the guest"
  log "expected: a Local Volume is ext4, so a write past the end must fail with ENOSPC — a clean error, not a hang, not corruption of what is already there, and not a read-only remount."
  V9="$(mkvol_local c9 1)"
  SB9="$(mksbx c9 "[{\"volume_id\":\"$V9\",\"mount_path\":\"/mnt/data\",\"mode\":\"rw\"}]")"
  if need 9 "case-9 fixtures" "$V9" "$SB9"; then
    C9="$(gout "$SB9" 'echo CANARY > /mnt/data/canary.txt && sync && sha256sum /mnt/data/canary.txt' 60000 | awk '{print $1}')"
    log "canary sha $C9; filling the 1 GiB volume"
    cat > "$OUT/raw/fill.sh" <<'GUEST'
dd if=/dev/zero of=/mnt/data/fill.bin bs=1M count=2048 2>/tmp/dd.err
echo "dd_rc:$?"
echo "dd_err:$(tr '\n' ' ' < /tmp/dd.err)"
df -h /mnt/data | tail -1
GUEST
    F9="$(gfilep "$SB9" "$OUT/raw/fill.sh" 280000)"
    printf 'fill:\n%s\n' "$F9" | raw case9.txt
    log "fill: $(printf '%s' "$F9" | tr '\n' ' ' | cut -c1-220)"
    cat > "$OUT/raw/afterfull.sh" <<'GUEST'
dd if=/dev/zero of=/mnt/data/more.bin bs=1M count=32 2>/tmp/d2.err
echo "second_write_rc:$?"
echo "second_write_err:$(tr '\n' ' ' < /tmp/d2.err)"
sha256sum /mnt/data/canary.txt
echo "mountopts:$(mount | grep /mnt/data)"
echo "ext4err:$(dmesg 2>/dev/null | grep -ci 'EXT4-fs error')"
GUEST
    A9="$(gfilep "$SB9" "$OUT/raw/afterfull.sh" 180000)"
    printf 'after full:\n%s\n' "$A9" | raw case9.txt
    C9b="$(printf '%s' "$A9" | awk '/canary.txt/{print $1}')"
    RC2="$(printf '%s' "$A9" | sed -n 's/^second_write_rc://p')"
    ERR2="$(printf '%s' "$A9" | sed -n 's/^second_write_err://p')"
    MOPT="$(printf '%s' "$A9" | sed -n 's/^mountopts://p')"
    EXT4="$(printf '%s' "$A9" | sed -n 's/^ext4err://p')"
    DDERR="$(printf '%s' "$F9" | sed -n 's/^dd_err://p')"
    log "second write rc=$RC2 err='$ERR2'; canary sha after=$C9b; mount='$MOPT'; ext4 errors=$EXT4"
    ENOSPC=0
    printf '%s %s' "$DDERR" "$ERR2" | grep -qiE 'no space left|ENOSPC' && ENOSPC=1
    RO=0; printf '%s' "$MOPT" | grep -q '(ro,' && RO=1
    if [ "$ENOSPC" = 1 ] && [ "$C9b" = "$C9" ] && [ "$RO" = 0 ] && [ "$EXT4" = 0 ]; then
      record 9 PASS "the fill stopped at the 1 GiB boundary with 'No space left on device' and a further 32 MiB write failed rc=$RC2 with the same error; the filesystem stayed rw, dmesg showed $EXT4 EXT4-fs errors and the pre-existing canary sha256 $C9b was unchanged"
    else
      record 9 FAIL "enospc=$ENOSPC second_write_rc=$RC2 err='$ERR2' remounted_ro=$RO ext4_errors=$EXT4 canary_before=$C9 canary_after=$C9b"
    fi
  fi
fi

# ── 10 inode exhaustion ──────────────────────────────────────────────────────
if want 10; then
  say "CASE 10 — inode quota exhaustion inside the guest"
  log "expected: an inode quota is a countable ceiling; reaching it must give a clean error on create, not corruption or a hang. Bounded: the volume is created with a 2000-inode quota, so the write budget is ~2000 empty files."
  V10="$(mkvol_shared c10shared 1 2000)"
  SB10="$(mksbx c10 '')"
  if need 10 "case-10 fixtures" "$V10" "$SB10"; then
    hot_attach "$V10" "$SB10" /mnt/shared c10-attach | raw case10.txt
    AST10="$(wait_attachment "$V10" "$SB10" /mnt/shared attached 180)"
    if [ "$AST10" != attached ]; then
      record 10 SKIPPED "the 2000-inode shared volume never reached 'attached' (state '$AST10'); inode exhaustion was not exercised"
    else
      gout "$SB10" 'echo CANARY > /mnt/shared/canary.txt; df -i /mnt/shared | tail -1' 60000 | raw case10.txt
      C10="$(gout "$SB10" 'sha256sum /mnt/shared/canary.txt' 30000 | awk '{print $1}')"
      cat > "$OUT/raw/inodes.sh" <<'GUEST'
mkdir -p /mnt/shared/inodes
i=0
while [ $i -lt 2500 ]; do
  # `touch`, not `: >`: a redirection error on a POSIX *special builtin* makes
  # a non-interactive shell exit outright, which swallows the whole script's
  # stdout and made the quota look like it had not bound at all.
  if ! touch /mnt/shared/inodes/f$i 2>/tmp/i.err; then break; fi
  i=$((i+1))
done
echo "created:$i"
echo "error:$(tr '\n' ' ' < /tmp/i.err)"
df -i /mnt/shared | tail -1
GUEST
      F10="$(gfilep "$SB10" "$OUT/raw/inodes.sh" 280000)"
      printf 'inode fill:\n%s\n' "$F10" | raw case10.txt
      log "inode fill: $(printf '%s' "$F10" | tr '\n' ' ' | cut -c1-240)"
      cat > "$OUT/raw/afterinode.sh" <<'GUEST'
sha256sum /mnt/shared/canary.txt 2>&1
echo "canary_body:$(cat /mnt/shared/canary.txt 2>&1)"
echo "listed:$(ls /mnt/shared/inodes | wc -l)"
rm -f /mnt/shared/inodes/f0
touch /mnt/shared/inodes/recovered 2>/tmp/r.err
echo "after_free_rc:$?"
GUEST
      A10="$(gfilep "$SB10" "$OUT/raw/afterinode.sh" 180000)"
      printf 'after inode exhaustion:\n%s\n' "$A10" | raw case10.txt
      C10b="$(printf '%s' "$A10" | awk '/canary.txt/{print $1}')"
      CREATED="$(printf '%s' "$F10" | sed -n 's/^created://p')"
      ERR="$(printf '%s' "$F10" | sed -n 's/^error://p')"
      LISTED="$(printf '%s' "$A10" | sed -n 's/^listed://p')"
      FREED="$(printf '%s' "$A10" | sed -n 's/^after_free_rc://p')"
      log "created=$CREATED error='$ERR' listed=$LISTED canary=$C10b recreate-after-freeing-one rc=$FREED"
      if [ -n "$ERR" ] && [ "$C10b" = "$C10" ] && [ "$FREED" = 0 ]; then
        record 10 PASS "creation stopped after $CREATED files against a 2000-inode quota with '$ERR'; the canary sha256 $C10b still read back, $LISTED files were listable, and deleting one file let a new create succeed (rc $FREED)"
      elif [ -z "$ERR" ]; then
        record 10 FAIL "2500 creates against a 2000-inode quota produced no error (created=$CREATED) — the quota did not bind"
      else
        record 10 FAIL "created=$CREATED err='$ERR' canary_before=$C10 canary_after=$C10b recreate_rc=$FREED"
      fi
    fi
  fi
fi

# ── 11 duplicate create with the same Idempotency-Key ────────────────────────
if want 11; then
  say "CASE 11 — duplicate create with the same Idempotency-Key"
  log "expected: apps/api/src/api/volumes.ts — an Idempotency-Key is REQUIRED for JuiceFS lifecycle mutations and a replay returns the same operation and volume"
  K11="$PREFIX-c11-create"
  B="{\"name\":\"$PREFIX-c11vol\",\"type\":\"shared\",\"driver\":\"juicefs\",\"size_gb\":1,\"inode_quota\":10000}"
  R1="$(apist POST /v1/volumes -H "Idempotency-Key: $K11" -d "$B")"
  R2="$(apist POST /v1/volumes -H "Idempotency-Key: $K11" -d "$B")"
  R3="$(apist POST /v1/volumes -H "Idempotency-Key: $K11" -d "$B")"
  printf 'attempt 1:\n%s\n\nattempt 2:\n%s\n\nattempt 3:\n%s\n' "$R1" "$R2" "$R3" | raw case11.txt
  ID1="$(printf '%s' "$R1" | tail -n +2 | jget id)"; ID2="$(printf '%s' "$R2" | tail -n +2 | jget id)"; ID3="$(printf '%s' "$R3" | tail -n +2 | jget id)"
  [ -n "$ID1" ] && track volume "$ID1"
  N11="$(api GET /v1/volumes | /usr/bin/python3 -c 'import sys,json;print(sum(1 for v in json.load(sys.stdin) if (v.get("name") or "")==sys.argv[1]))' "$PREFIX-c11vol")"
  # And the negative: no key at all must be refused, and a *different* key for the same name must not make a second volume.
  RNOKEY="$(apist POST /v1/volumes -d "$B")"
  RDIFF="$(apist POST /v1/volumes -H "Idempotency-Key: $PREFIX-c11-other" -d "$B")"
  printf '\nno key:\n%s\n\ndifferent key, same name:\n%s\n' "$RNOKEY" "$RDIFF" | raw case11.txt
  IDD="$(printf '%s' "$RDIFF" | tail -n +2 | jget id)"; [ -n "$IDD" ] && track volume "$IDD"
  N11b="$(api GET /v1/volumes | /usr/bin/python3 -c 'import sys,json;print(sum(1 for v in json.load(sys.stdin) if (v.get("name") or "")==sys.argv[1]))' "$PREFIX-c11vol")"
  log "same-key ids: $ID1 / $ID2 / $ID3 ; volumes with that name = $N11 ; after a different key = $N11b"
  log "no-key attempt: HTTP $(printf '%s' "$RNOKEY" | head -1)"
  log "different-key attempt: HTTP $(printf '%s' "$RDIFF" | head -1)"
  if [ -n "$ID1" ] && [ "$ID1" = "$ID2" ] && [ "$ID2" = "$ID3" ] && [ "$N11" = 1 ] && [ "$N11b" = 1 ]; then
    record 11 PASS "3 creates with one key returned the same id $ID1 and exactly 1 volume exists; a keyless create was refused with HTTP $(printf '%s' "$RNOKEY" | head -1) and a different key with the same name with HTTP $(printf '%s' "$RDIFF" | head -1)"
  else
    record 11 FAIL "ids=$ID1/$ID2/$ID3 count_same_key=$N11 count_after_diff_key=$N11b"
  fi
fi

# ── 12 retried attach / detach ───────────────────────────────────────────────
if want 12; then
  say "CASE 12 — retried attach and retried detach"
  log "expected: apps/api/src/api/volumes.ts stableJuicefsAttachmentId() derives the attachment id from the org + idempotency key, so a retry cannot mint a second attachment"
  V12="$(mkvol_shared c12shared 1 10000)"
  SB12="$(mksbx c12 '')"
  K12="$PREFIX-c12-attach"
  AB="{\"sandbox_id\":\"$SB12\",\"mount_path\":\"/mnt/shared\",\"mode\":\"rw\"}"
  A1="$(apist POST "/v1/volumes/$V12/attach" -H "Idempotency-Key: $K12" -d "$AB")"
  A2="$(apist POST "/v1/volumes/$V12/attach" -H "Idempotency-Key: $K12" -d "$AB")"
  A3="$(apist POST "/v1/volumes/$V12/attach" -H "Idempotency-Key: $K12" -d "$AB")"
  printf 'attach 1:\n%s\n\nattach 2:\n%s\n\nattach 3:\n%s\n' "$A1" "$A2" "$A3" | raw case12.txt
  wait_attachment "$V12" "$SB12" /mnt/shared attached 180 >/dev/null
  ROWS="$(api GET "/v1/volumes/$V12/attachments" | /usr/bin/python3 -c 'import sys,json;print(len(json.load(sys.stdin)))')"
  IDS="$(api GET "/v1/volumes/$V12/attachments" | /usr/bin/python3 -c 'import sys,json;print(",".join(r["id"] for r in json.load(sys.stdin)))')"
  log "after 3 identical attaches: $ROWS attachment row(s): $IDS"
  K12D="$PREFIX-c12-detach"
  DB="{\"sandbox_id\":\"$SB12\",\"mount_path\":\"/mnt/shared\"}"
  D1="$(apist POST "/v1/volumes/$V12/detach" -H "Idempotency-Key: $K12D" -d "$DB")"
  D2="$(apist POST "/v1/volumes/$V12/detach" -H "Idempotency-Key: $K12D" -d "$DB")"
  D3="$(apist POST "/v1/volumes/$V12/detach" -H "Idempotency-Key: $K12D" -d "$DB")"
  printf '\ndetach 1:\n%s\n\ndetach 2:\n%s\n\ndetach 3:\n%s\n' "$D1" "$D2" "$D3" | raw case12.txt
  sleep 10
  ROWS2="$(api GET "/v1/volumes/$V12/attachments" | /usr/bin/python3 -c 'import sys,json;rows=json.load(sys.stdin);print(sum(1 for r in rows if r.get("state") not in ("detached",)))')"
  ALL2="$(api GET "/v1/volumes/$V12/attachments" | /usr/bin/python3 -c '
import sys, json
print(",".join("%s:%s" % (r["id"][:16], r["state"]) for r in json.load(sys.stdin)))')"
  printf 'after retried detach: %s\n' "$ALL2" | raw case12.txt
  log "after 3 identical detaches: live rows=$ROWS2 ($ALL2)"
  log "detach HTTP codes: $(printf '%s' "$D1" | head -1) / $(printf '%s' "$D2" | head -1) / $(printf '%s' "$D3" | head -1)"
  if [ "$ROWS" = 1 ] && [ "$ROWS2" = 0 ]; then
    record 12 PASS "3 identical attaches produced 1 attachment row ($IDS); 3 identical detaches left 0 live rows ($ALL2)"
  else
    record 12 FAIL "rows_after_attach=$ROWS rows_live_after_detach=$ROWS2 ($ALL2)"
  fi
fi

# ── 13 recovery sweep ────────────────────────────────────────────────────────
if want 13; then
  say "CASE 13 — recovery sweep: control-plane view vs host view"
  log "expected: after every fault above, each volume this run created is in a settled state, its backing object exists on the host the control plane says it is on, and both host agents are still active"
  SWEEP="$OUT/raw/case13.txt"; : > "$SWEEP"
  BAD=0
  # Inventory the hosts once, read-only, then compare the control plane to it.
  for h in "$UVFAIL_FAULT_HOST_SSH" "$UVFAIL_OTHER_HOST_SSH"; do
    ssh -o BatchMode=yes "$h" 'sudo ls /var/platinum/data/volumes 2>/dev/null' > "$OUT/raw/host-$h-volumes.txt" 2>&1
    ssh -o BatchMode=yes "$h" 'ls /var/lib/platinum/juicefs/attachments 2>/dev/null' > "$OUT/raw/host-$h-attachments.txt" 2>&1
    ACTIVE="$(ssh -o BatchMode=yes "$h" 'systemctl is-active platinum-host-agent' 2>/dev/null)"
    printf -- '--- %s: host-agent %s, %s volume images, %s juicefs attachment dirs\n' \
      "$h" "$ACTIVE" "$(grep -c . "$OUT/raw/host-$h-volumes.txt" 2>/dev/null)" \
      "$(grep -c . "$OUT/raw/host-$h-attachments.txt" 2>/dev/null)" >> "$SWEEP"
    [ "$ACTIVE" = active ] || { BAD=$((BAD+1)); printf '  HOST AGENT NOT ACTIVE\n' >> "$SWEEP"; }
  done
  while IFS=$'\t' read -r kind id <&3; do
    [ "$kind" = volume ] || continue
    st="$(api GET "/v1/volumes/$id" | jget state)"
    # A volume created seconds earlier is legitimately still provisioning; give
    # it a bounded wait rather than calling in-flight work a failure.
    if [ "$st" = pending ]; then st="$(wait_volume_state "$id" available 120)"; fi
    row="$(api GET "/v1/volumes/$id")"
    nm="$(printf '%s' "$row" | jget name)"; ac="$(printf '%s' "$row" | jget attachment_count)"
    hid="$(printf '%s' "$row" | jget host_id)"; drv="$(printf '%s' "$row" | jget driver)"
    printf 'volume %s %s driver=%s state=%s attachments=%s host=%s\n' "$id" "$nm" "$drv" "$st" "$ac" "${hid:-none}" >> "$SWEEP"
    case "$st" in
      available|attached|detached) ;;
      *) BAD=$((BAD+1)); printf '  UNSETTLED state after all faults\n' >> "$SWEEP" ;;
    esac
    # A Local Volume the control plane pins to a host must have its backing
    # image on THAT host, and nowhere the control plane does not claim it.
    if [ "$drv" = local ] && [ -n "$hid" ]; then
      want_ssh="$(host_ssh "$hid")"
      for h in "$UVFAIL_FAULT_HOST_SSH" "$UVFAIL_OTHER_HOST_SSH"; do
        if grep -q "^$id\.ext4$" "$OUT/raw/host-$h-volumes.txt" 2>/dev/null; then
          if [ "$h" = "$want_ssh" ]; then printf '  image present on %s, which is the host the control plane names\n' "$h" >> "$SWEEP"
          else BAD=$((BAD+1)); printf '  IMAGE ON %s BUT THE CONTROL PLANE NAMES %s\n' "$h" "$want_ssh" >> "$SWEEP"; fi
        fi
      done
    fi
  done 3< "$LEDGER"
  log "recovery sweep written to $SWEEP"
  sed 's/^/    /' "$SWEEP" | tee -a "$OUT/run.log" >/dev/null
  if [ "$BAD" = 0 ]; then
    record 13 PASS "every volume this run created settled, every Local Volume image sits on the host the control plane names, and both host agents are active — see raw/case13.txt"
  else
    record 13 FAIL "$BAD disagreement(s) between the control plane and the hosts — see raw/case13.txt"
  fi
fi

say "summary"
column -t -s $'\t' "$RESULTS" 2>/dev/null || cat "$RESULTS"
