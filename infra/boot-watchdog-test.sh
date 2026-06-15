#!/usr/bin/env bash
# boot-watchdog-test.sh — integration test for the crashed-sandbox boot watchdog.
#
# Reproduces the "deleted /bin → guest kernel-panics on next cold boot → CH pins
# a vCPU forever while the sandbox stays state=running" footgun, and asserts the
# boot watchdog reaps it to failed-start instead.
#
# This is an INTEGRATION test: it needs a live control plane + a real data-plane
# host (it boots real microVMs). Run it from a box that can reach the CP API.
#
# The host-agent under test must run with the watchdog in KILL mode and a short
# grace so the test doesn't take minutes:
#
#     PT_BOOT_WATCHDOG=kill PT_BOOT_GRACE_S=30 PT_BOOT_PROBE_S=3 ./host-agent ...
#
# In the default (mark) mode the box will NOT transition to failed-start; the
# watchdog only logs "[boot-watchdog] <id> WOULD be reaped". In that case watch
# the host-agent log instead of this script's state assertion.
#
# Env:
#   API_BASE   control plane base URL      (default http://127.0.0.1:3000)
#   TOKEN      admin/api bearer token      (default: read from apps/api/.env)
#   TEMPLATE   usr-merged Debian/Ubuntu template (default python3.12-bookworm-fixed)
#   RAM_MB / CPU / DISK_GB  sized to the template minimums (default 2048/2/2)
#   GRACE_WAIT how long to wait for the watchdog verdict (default 90s)
set -euo pipefail

API_BASE="${API_BASE:-http://127.0.0.1:3000}"
TEMPLATE="${TEMPLATE:-python3.12-bookworm-fixed}"
RAM_MB="${RAM_MB:-2048}"; CPU="${CPU:-2}"; DISK_GB="${DISK_GB:-2}"
GRACE_WAIT="${GRACE_WAIT:-90}"
TOKEN="${TOKEN:-$(grep -E '^ADMIN_TOKEN=' "$(dirname "$0")/../apps/api/.env" 2>/dev/null | cut -d= -f2 || true)}"
[ -n "$TOKEN" ] || { echo "FAIL: no TOKEN (set TOKEN= or apps/api/.env ADMIN_TOKEN)"; exit 2; }

auth=(-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json")
api() { curl -fsS -m 120 "${auth[@]}" "$@"; }

cleanup() { [ -n "${SBX:-}" ] && curl -fsS -m 30 -X DELETE "${auth[@]}" "$API_BASE/v1/sandboxes/$SBX" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "1/5 create throwaway sandbox ($TEMPLATE)"
SBX=$(api -X POST "$API_BASE/v1/sandboxes" \
  -d "{\"template\":\"$TEMPLATE\",\"ram_mb\":$RAM_MB,\"cpu\":$CPU,\"disk_gb\":$DISK_GB,\"name\":\"bootwd-test\",\"wait\":true}" \
  | sed -E 's/.*"id":"([^"]+)".*/\1/')
echo "    sandbox=$SBX"

echo "2/5 sanity: exec works, /bin is the usr-merge symlink"
api -X POST "$API_BASE/v1/sandboxes/$SBX/exec" \
  -d '{"cmd":["sh","-c","readlink /bin || echo NOT-A-SYMLINK"],"timeout_ms":15000}' \
  | grep -q 'usr/bin' || { echo "FAIL: /bin is not a usr-merge symlink on this template — pick a Debian/Ubuntu template"; exit 1; }

echo "3/5 delete /bin (the footgun)"
api -X DELETE "$API_BASE/v1/sandboxes/$SBX/files?path=/bin&recurse=true" >/dev/null
api -X POST "$API_BASE/v1/sandboxes/$SBX/exec" \
  -d '{"cmd":["sh","-c","ls -ld /bin 2>&1 || true"],"timeout_ms":15000}' | grep -q 'No such file' \
  && echo "    /bin gone (exec still works via /usr/bin/sh — terminal is now broken)"

echo "4/5 stop + resize → force a cold boot from the corrupt rootfs"
api -X POST "$API_BASE/v1/sandboxes/$SBX/stop" >/dev/null; sleep 4
api -X POST "$API_BASE/v1/sandboxes/$SBX/resize" -d "{\"cpu\":$((CPU+1))}" >/dev/null || true

echo "5/5 assert the watchdog reaps it to failed-start within ${GRACE_WAIT}s (kill mode)"
deadline=$(( $(date +%s) + GRACE_WAIT + 20 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  state=$(api "$API_BASE/v1/sandboxes/$SBX" | sed -E 's/.*"state":"([^"]+)".*/\1/')
  echo "    state=$state"
  case "$state" in
    failed-start) echo "PASS: watchdog reaped the crashed boot to failed-start"; exit 0;;
    crashed)      echo "PASS: watchdog reaped the crashed boot to crashed"; exit 0;;
  esac
  sleep 5
done
echo "FAIL: sandbox never reached a failed state within the grace window."
echo "      If host-agent runs in the default PT_BOOT_WATCHDOG=mark mode this is EXPECTED —"
echo "      check the host-agent log for '[boot-watchdog] $SBX WOULD be reaped' instead."
exit 1
