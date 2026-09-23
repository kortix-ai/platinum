#!/usr/bin/env bash
# One PASS/FAIL/SKIP line per moving part of the rig. Read-only everywhere.
#
#   ./check.sh           CP, DB, dashboard, S3, flags, hosts as the CP sees them
#   ./check.sh --hosts   also probe each host over ssh (read-only)
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
set +e  # report every line; never stop at the first failure
fail=0
ok()   { printf '  PASS  %s\n' "$1"; }
no()   { printf '  FAIL  %s: %s\n' "$1" "$2"; fail=1; }
skip() { printf '  SKIP  %s: %s\n' "$1" "$2"; }

echo "local"
gv_require_bun >/dev/null 2>&1 && ok "bun $("$GV_BUN" --version)" || no bun "need >= 1.4.2 at $GV_BUN"
if [ -f "$GV_DIR/.rig.env" ]; then
  perm="$(stat -f %Lp "$GV_DIR/.rig.env" 2>/dev/null || stat -c %a "$GV_DIR/.rig.env")"
  [ "$perm" = 600 ] && ok ".rig.env mode 600" || no ".rig.env" "mode $perm, want 600"
  git -C "$GV_ROOT" check-ignore -q "verify/good-volumes/.rig.env" && ok ".rig.env ignored by git" || no ".rig.env" "NOT ignored by git"
else
  no ".rig.env" "missing: ./mkenv.sh"; exit 1
fi
pg_isready -q -h 127.0.0.1 && ok "postgres 127.0.0.1:5432" || no postgres "pg_isready failed"
if psql -h 127.0.0.1 -d "$GV_DB" -Atc 'select 1' >/dev/null 2>&1; then
  applied=$(psql -h 127.0.0.1 -d "$GV_DB" -Atc "select count(*) from drizzle.__drizzle_migrations")
  files=$(ls "$GV_ROOT"/apps/api/drizzle/migrations/*.sql | wc -l | tr -d ' ')
  [ "$applied" -ge "$files" ] && ok "drizzle lane $applied/$files" || no "drizzle lane" "$applied applied of $files files: ./db-reset.sh"
  vt=$(psql -h 127.0.0.1 -d "$GV_DB" -Atc "select count(*) from information_schema.tables where table_name in ('volume_commits','volume_mounts','volume_merge_jobs','volume_commit_intents','volume_tags')")
  [ "$vt" = 5 ] && ok "v1 volume tables" || skip "v1 volume tables" "$vt/5 (0111_vol_v1 not applied yet)"
  tp=$(psql -h 127.0.0.1 -d "$GV_DB" -Atc "select state from templates where id='$GV_TEMPLATE_ID'")
  [ "$tp" = ready ] && ok "template $GV_TEMPLATE_NAME row" || no template "row missing: ./seed.sh"
else
  no "database $GV_DB" "cannot connect: ./db-reset.sh"
fi

echo "control plane"
if curl -fsS -m 5 "$GV_CP/health" >/dev/null 2>&1; then
  ok "health $GV_CP"
  n=$(gv_listeners "$GV_CP_PORT")
  [ "$n" = 1 ] && ok "one listener on :$GV_CP_PORT" || no "port :$GV_CP_PORT" "$n listeners (SO_REUSEPORT co-bind): results unreliable"
  pid=$(gv_pid_on_port "$GV_CP_PORT"); cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)
  case "$cwd" in "$GV_ROOT"*) ok "CP runs from this worktree";; *) no "CP cwd" "$cwd is not this worktree";; esac
  ADMIN="$(gv_env_get ADMIN_TOKEN)"; KEY="$(gv_env_get GV_API_KEY)"
  if [ -n "$KEY" ]; then
    c=$(curl -sS -o /dev/null -w '%{http_code}' -m 5 -H "Authorization: Bearer $KEY" "$GV_CP/v1/sandboxes?limit=1")
    [ "$c" = 200 ] && ok "API key works" || no "API key" "GET /v1/sandboxes -> $c: ./seed.sh"
  else
    no "API key" "not seeded: ./seed.sh"
  fi
  cfg=$(curl -fsS -m 5 -H "Authorization: Bearer $ADMIN" "$GV_CP/internal/admin/config.json" 2>/dev/null || echo '{"config":[]}')
  for k in flags.volumes_enabled flags.vol_v1_enabled flags.vol_l2_enabled flags.vol_fast_commit_ack; do
    v=$(echo "$cfg" | jq -r --arg k "$k" '[.config[] | select(.key==$k) | .value] | if length==0 then "absent" else (.[0]|tostring) end')
    case "$k:$v" in
      *:absent) skip "$k" "not registered by this CP build yet" ;;
      flags.volumes_enabled:true|flags.vol_v1_enabled:true) ok "$k = true" ;;
      flags.volumes_enabled:*|flags.vol_v1_enabled:*) no "$k" "is $v: ./seed.sh" ;;
      *) ok "$k = $v" ;;
    esac
  done
  if [ -n "$KEY" ]; then
    c=$(curl -sS -o "$GV_STATE/limits.json" -w '%{http_code}' -m 5 -H "Authorization: Bearer $KEY" "$GV_CP/v1/volumes/limits")
    case "$c" in 200) ok "GET /v1/volumes/limits $(jq -c . "$GV_STATE/limits.json")";;
      404) skip "/v1/volumes" "404 (routes or flags not live in this CP build)";;
      *) no "/v1/volumes/limits" "HTTP $c";; esac
    rm -f "$GV_STATE/limits.json"
  fi
  hosts=$(curl -fsS -m 5 -H "Authorization: Bearer $ADMIN" "$GV_CP/v1/admin/hosts" 2>/dev/null || echo '[]')
  echo "$hosts" | jq -r 'def HL: if type=="array" then . else (.hosts // []) end; HL[]? | "\(.id) \(.state) \(.public_ip // .publicIp // "-") agent=\(.agent_version // .agentVersion // "-") volV=\(.vol_v // .volV // 0) volFp=\((.vol_config_fingerprint // .volConfigFingerprint // "-")|tostring|.[0:12]) hb=\(.last_heartbeat // .lastHeartbeat // "-")"' \
    | sed 's/^/        /' >"$GV_STATE/hosts.txt"
  nready=$(echo "$hosts" | jq 'def HL: if type=="array" then . else (.hosts // []) end; [HL[]? | select(.state=="ready")] | length')
  nvol=$(echo "$hosts" | jq 'def HL: if type=="array" then . else (.hosts // []) end; [HL[]? | select(.state=="ready" and ((.vol_v // .volV // 0) >= 1))] | length')
  [ "$nready" -gt 0 ] && ok "$nready ready host(s), $nvol with volV>=1" || skip "hosts" "none registered with this CP yet (see RIG.md: re-homing the fleet)"
  cat "$GV_STATE/hosts.txt"
else
  no "control plane" "no /health on $GV_CP: ./up.sh cp"
fi

echo "dashboard"
curl -fsS -m 8 -o /dev/null "http://localhost:$GV_WEB_PORT" 2>/dev/null && ok "http://localhost:$GV_WEB_PORT" || no dashboard "not answering: ./up.sh web"
n=$(gv_listeners "$GV_WEB_PORT"); [ "$n" -le 1 ] && ok "at most one listener on :$GV_WEB_PORT" || no "port :$GV_WEB_PORT" "$n listeners"

echo "object storage"
out=$(cd "$GV_DIR" && "$GV_BUN" --env-file="$GV_DIR/.rig.env" lib/s3probe.ts 2>&1 | tail -1)
echo "$out" | grep -q '"ok":true' && ok "s3 $(echo "$out" | jq -r '"\(.bucket)/\(.prefix)/: \(.objects) objects, \(.vol_objects) under vol/"')" || no s3 "$out"

if [ "${1:-}" = "--hosts" ]; then
  echo "hosts (ssh, read-only)"
  for H in $GV_HOSTS; do
    r=$(gv_ssh "$H" "cp=\$(sudo sed -n 's/^CONTROL_PLANE_URL=//p' /etc/platinum/host.env | tail -1)
      b=\$(sudo sed -n 's/^PT_S3_BUCKET=//p' /etc/platinum/host.env | tail -1)/\$(sudo sed -n 's/^PT_S3_PREFIX=//p' /etc/platinum/host.env | tail -1)
      echo \"cp=\$cp s3=\$b agent=\$(systemctl is-active platinum-host-agent) ublk=\$(cat /sys/module/ublk_drv/initstate 2>/dev/null || echo no) pt-volfs=\$(test -x /usr/local/bin/pt-volfs && echo yes || echo no) gv-base=\$(sudo test -f $GV_TEMPLATE_DIR/rootfs.ext4 && echo yes || echo no) vms=\$(ps -eo args | grep -c '[c]loud-hypervisor')\"" 2>&1 || echo unreachable)
    case "$r" in *"cp=$GV_CP_URL_FLEET "*) ok "$H $r";; unreachable*) no "$H" "ssh unreachable";; *) skip "$H" "$r (not re-homed to this CP)";; esac
  done
  r=$(gv_ssh "$GV_L2_HOST" "echo \"storage-agent=\$(systemctl is-active platinum-storage-agent) root_free=\$(df -h / | awk 'NR==2{print \$4}')\"" 2>&1 || echo unreachable)
  skip "L2 $GV_L2_HOST" "$r (L2 not started until vold exists)"
fi

exit $fail
