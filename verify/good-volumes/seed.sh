#!/usr/bin/env bash
# Seed the rig: a dev user (which gets its own personal org), an API key for it,
# the volume feature flags, and the gv-base template row. Idempotent: an
# existing user signs in, an existing key in .rig.env is re-verified and kept.
# Secrets are written to .rig.env only, never printed.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
gv_require_env

ENVF="$GV_DIR/.rig.env"
ADMIN="$(gv_env_get ADMIN_TOKEN)"
EMAIL="$(gv_env_get GV_USER_EMAIL)"
PASS="$(gv_env_get GV_USER_PASSWORD)"
NAME="$(gv_env_get GV_USER_NAME)"
JAR="$GV_STATE/cookies.txt"
ORIGIN="http://localhost:$GV_WEB_PORT"

setenv() { # setenv KEY VALUE: replace a line in .rig.env in place
  local k="$1" v="$2" tmp; tmp="$(mktemp "$GV_STATE/env.XXXXXX")"
  awk -v k="$k" -v v="$v" 'BEGIN{d=0} $0 ~ "^"k"=" {print k"="v; d=1; next} {print} END{if(!d) print k"="v}' "$ENVF" >"$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$ENVF"
}

curl -fsS -m 5 "$GV_CP/health" >/dev/null || { echo "control plane not up on $GV_CP (./up.sh cp)" >&2; exit 1; }

# 1. user + session (sign-up is open; a second run just signs in)
body="$(jq -nc --arg e "$EMAIL" --arg p "$PASS" --arg n "$NAME" '{email:$e,password:$p,name:$n}')"
code=$(curl -sS -o "$GV_STATE/signup.json" -w '%{http_code}' -H 'content-type: application/json' -H "Origin: $ORIGIN" \
  -X POST "$GV_CP/api/auth/sign-up/email" -d "$body")
case "$code" in 200) echo "user: created $EMAIL";; *) echo "user: sign-up answered $code (existing user is fine)";; esac
rm -f "$JAR"
code=$(curl -sS -c "$JAR" -o "$GV_STATE/signin.json" -w '%{http_code}' -H 'content-type: application/json' -H "Origin: $ORIGIN" \
  -X POST "$GV_CP/api/auth/sign-in/email" -d "$(jq -nc --arg e "$EMAIL" --arg p "$PASS" '{email:$e,password:$p}')")
[ "$code" = 200 ] || { echo "sign-in failed ($code): $(head -c 300 "$GV_STATE/signin.json")" >&2; exit 1; }
rm -f "$GV_STATE/signup.json" "$GV_STATE/signin.json"

org="$(curl -fsS -b "$JAR" -H "Origin: $ORIGIN" "$GV_CP/v1/auth/me" | jq -r '.org.id // .orgId // .activeOrganizationId // .org_id // empty')"
[ -n "$org" ] || org="$(psql -h 127.0.0.1 -d "$GV_DB" -Atc "select m.organization_id from bauth_member m join bauth_user u on u.id=m.user_id where lower(u.email)=lower('$EMAIL') order by m.created_at limit 1")"
[ -n "$org" ] || { echo "could not resolve the user's org" >&2; exit 1; }
setenv GV_ORG_ID "$org"
echo "org: $org"

# 2. API key: keep a working one, otherwise mint.
key="$(gv_env_get GV_API_KEY)"
if [ -n "$key" ] && curl -fsS -m 5 -o /dev/null -H "Authorization: Bearer $key" "$GV_CP/v1/sandboxes?limit=1"; then
  echo "api key: existing key still valid"
else
  key="$(curl -fsS -b "$JAR" -H "Origin: $ORIGIN" -H 'content-type: application/json' -X POST "$GV_CP/v1/auth/api-keys" \
    -d '{"name":"gv-rig"}' | jq -r .token)"
  [ -n "$key" ] && [ "$key" != null ] || { echo "api key mint failed" >&2; exit 1; }
  setenv GV_API_KEY "$key"
  echo "api key: minted (stored in .rig.env as GV_API_KEY)"
fi

# 3. Feature flags. Unknown keys are reported, not fatal: the CP lane may not
# have registered a flag yet.
setcfg() {
  local k="$1" v="$2" c
  c=$(curl -sS -o "$GV_STATE/cfg.json" -w '%{http_code}' -X PUT -H "Authorization: Bearer $ADMIN" \
    -H 'content-type: application/json' "$GV_CP/internal/admin/config/$k" -d "{\"value\":$v}")
  if [ "$c" = 200 ]; then echo "config: $k = $v"; else echo "config: $k NOT set ($c: $(head -c 160 "$GV_STATE/cfg.json"))"; fi
  rm -f "$GV_STATE/cfg.json"
}
setcfg flags.volumes_enabled true
setcfg flags.vol_v1_enabled true
setcfg flags.vol_l2_enabled "${GV_L2:-false}"
setcfg flags.vol_fast_commit_ack "${GV_FAST_ACK:-false}"

# 4. Template row. The rootfs is built on each host by deploy-hosts.sh; the row
# is global (org_id NULL) so every rig org can use it. total_size_bytes > 0 with
# no manifest marks it local-only (never evicted, never materialized from S3).
psql -q -h 127.0.0.1 -d "$GV_DB" -v ON_ERROR_STOP=1 <<SQL
INSERT INTO templates (id, org_id, name, version, region, kernel_path, rootfs_path,
                       default_cpu, default_ram_mb, default_disk_gb, state, total_size_bytes)
VALUES ('$GV_TEMPLATE_ID', NULL, '$GV_TEMPLATE_NAME', '1', 'eu-west',
        '/var/platinum/data/templates/_kernel/vmlinux', '$GV_TEMPLATE_DIR/rootfs.ext4',
        2, 1024, 4, 'ready', 1)
ON CONFLICT (id) DO UPDATE SET rootfs_path = EXCLUDED.rootfs_path, state = 'ready';
SQL
echo "template: $GV_TEMPLATE_NAME ($GV_TEMPLATE_ID) -> $GV_TEMPLATE_DIR/rootfs.ext4"

# 5. Host-pinned copies. The create API has no host pin, but a template with
# host_id and no manifest schedules only on that host, which is exactly what the
# cross-host scenarios need. One row per ready host, named gv-base-h<N> in
# internal-IP order, written to .state/hosts.json for the e2e harness.
# Re-run seed.sh after the fleet registers.
psql -h 127.0.0.1 -d "$GV_DB" -At -F $'\t' -c \
  "select id, coalesce(internal_ip,''), coalesce(public_ip,''), region from hosts where state='ready' order by internal_ip, id" \
  >"$GV_STATE/hosts.tsv"
n=0; json="["
while IFS=$'\t' read -r hid iip pip region; do
  [ -n "$hid" ] || continue
  n=$((n+1)); tname="$GV_TEMPLATE_NAME-h$n"; tid="${GV_TEMPLATE_ID}_h$n"
  psql -q -h 127.0.0.1 -d "$GV_DB" -v ON_ERROR_STOP=1 <<SQL
INSERT INTO templates (id, org_id, name, version, region, kernel_path, rootfs_path,
                       default_cpu, default_ram_mb, default_disk_gb, state, total_size_bytes, host_id)
VALUES ('$tid', NULL, '$tname', '1', '$region', '/var/platinum/data/templates/_kernel/vmlinux',
        '$GV_TEMPLATE_DIR/rootfs.ext4', 2, 1024, 4, 'ready', 1, '$hid')
ON CONFLICT (id) DO UPDATE SET host_id = EXCLUDED.host_id, region = EXCLUDED.region, state = 'ready';
SQL
  [ "$n" -gt 1 ] && json="$json,"
  json="$json{\"alias\":\"h$n\",\"id\":\"$hid\",\"internal_ip\":\"$iip\",\"public_ip\":\"$pip\",\"template\":\"$tname\"}"
  echo "template: $tname pinned to $hid ($iip)"
done <"$GV_STATE/hosts.tsv"
echo "$json]" | jq . >"$GV_STATE/hosts.json"
rm -f "$GV_STATE/hosts.tsv"
[ "$n" -gt 0 ] || echo "hosts: none ready yet; re-run ./seed.sh after the fleet registers"

rm -f "$JAR"
echo "seed done. Login: $EMAIL at http://localhost:$GV_WEB_PORT (password + API key in .rig.env)"
