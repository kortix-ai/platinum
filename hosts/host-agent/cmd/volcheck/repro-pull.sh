#!/bin/bash
# repro-pull.sh write|delete — two pull anomalies volcheck found, against a
# control plane (PT_API_URL, PT_TOKEN; TEMPLATE defaults to gv-base-h2).
#
#   write:  a sandbox file write issued while a pull runs answers 200, lands
#           on the root disk under the unmounted mount point, and is hidden
#           when the pull mounts the volume again: it reaches no commit.
#   delete: a pull right after a delete answers commit null (the device looks
#           clean, the guest has not flushed the unlink), and the head keeps
#           the file until the next cadence save.
set -u
CP=${PT_API_URL:?}; K=${PT_TOKEN:?}; TPL=${TEMPLATE:-gv-base-h2}
H=(-H "Authorization: Bearer $K" -H "Content-Type: application/json")
N=volcheck-repro-$(date +%s)
curl -s "${H[@]}" -X POST "$CP/v1/volumes" -d "{\"name\":\"$N\",\"sync_mode\":\"git\"}" > /dev/null
S=$(curl -s "${H[@]}" -X POST "$CP/v1/sandboxes?wait_for_state=running" -d "{\"template\":\"$TPL\",\"volumes\":{\"/data\":{\"volume\":\"$N\"}}}")
SBX=$(echo "$S" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
MNT=$(echo "$S" | python3 -c 'import sys,json;print(json.load(sys.stdin)["volume_mounts"][0]["id"])')
trap 'curl -s "${H[@]}" -X DELETE "$CP/v1/sandboxes/$SBX" > /dev/null' EXIT
ex() { curl -s "${H[@]}" -X POST "$CP/v1/sandboxes/$SBX/exec" -d "{\"cmd\":[\"sh\",\"-c\",\"$1\"],\"timeout_ms\":120000}" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("result",{}).get("stdout","").strip())'; }
put() { echo "$2" | curl -s -o /dev/null -w '%{http_code}' -X PUT "$CP/v1/sandboxes/$SBX/files/atomic?path=$1" -H "Authorization: Bearer $K" --data-binary @-; }
pull() { curl -s "${H[@]}" -X POST "$CP/v1/sandboxes/$SBX/volumes/$MNT/pull" -d '{}'; }
head_files() { curl -s "${H[@]}" "$CP/v1/volumes/$N/files?recursive=true" | python3 -c 'import sys,json;print(sorted(e["path"] for e in json.load(sys.stdin)["entries"]))'; }
sleep 5
case "${1:-write}" in
write)
  ex "head -c 150000000 /dev/urandom > /data/big; sync" > /dev/null
  curl -s "${H[@]}" -H "Prefer: respond-async, wait=0" -X POST "$CP/v1/sandboxes/$SBX/volumes/$MNT/pull" -d '{}' > /dev/null
  sleep 0.8
  echo "write during the pull: HTTP $(put /data/w during-pull); volume mounts in the guest: $(ex 'grep -c /data /proc/mounts')"
  for _ in $(seq 120); do
    [ "$(curl -s "${H[@]}" "$CP/v1/sandboxes/$SBX/volumes/$MNT" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("state"))')" = mounted ] && break; sleep 1
  done
  echo "after the pull, /data: $(ex 'ls /data | xargs')"
  echo "under the mount point on the root disk: $(ex 'mkdir -p /tmp/rt; mount --bind / /tmp/rt; ls /tmp/rt/data | xargs; umount /tmp/rt')"
  pull > /dev/null
  echo "head: $(head_files)   (w missing = the acknowledged write was lost)"
  ;;
delete)
  put /data/x v > /dev/null; pull > /dev/null; sleep 8
  curl -s -o /dev/null -X DELETE "$CP/v1/sandboxes/$SBX/files?path=/data/x" -H "Authorization: Bearer $K"
  echo "pull right after the delete: $(pull)"
  echo "head: $(head_files)   (/x still there = the pull did not commit the delete)"
  sleep 10; echo "10 s later: $(head_files)"
  ;;
esac
