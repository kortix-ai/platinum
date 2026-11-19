#!/bin/bash
# Run on the prod CP as root. Provisions the Paris regional DB (phase 1). Never prints secrets.
#   bash eu-provision.sh create      # create the instance (idempotent: refuses if the name exists)
#   bash eu-provision.sh status      # instance status + endpoint (no secrets)
#   bash eu-provision.sh harden      # ACL to the CP only, logical replication on, app user
#   bash eu-provision.sh rtt         # SELECT 1 x20 from this CP
set -euo pipefail
umask 077
set -a; . /etc/platinum.env; set +a
export SCW_TOK="$PT_S3_SECRET_KEY"
P=fb547a3d-7fd0-43a3-9180-092c502060c9      # platinum-prod project
NAME=platinum-eu-regional
ENVF=/etc/platinum/eu-regional.env
R=rdb/v1/regions/fr-par
Q=/root/scwq.py

iid() { MAXOUT=2000000 python3 $Q get "$R/instances?project_id=$P&name=$NAME" | python3 -c 'import json,sys; d=json.load(sys.stdin); i=[x for x in d.get("instances",[]) if x["name"]=="'$NAME'"]; print(i[0]["id"] if i else "")'; }

case "${1:-status}" in
create)
  [ -z "$(iid)" ] || { echo "instance $NAME already exists: $(iid)"; exit 0; }
  if [ ! -f "$ENVF" ]; then
    python3 - "$ENVF" <<'PY'
import secrets, sys
def pw(): return secrets.token_urlsafe(24).replace("-", "x") + "Aa1_"
open(sys.argv[1], "w").write(f"PAR_ADMIN_USER=platinum_admin_eu\nPAR_ADMIN_PW={pw()}\nPAR_APP_USER=platinum_app_eu\nPAR_APP_PW={pw()}\n")
PY
    chmod 600 "$ENVF"
  fi
  . "$ENVF"
  BODY=/root/.eu-create.json
  python3 - "$BODY" "$PAR_ADMIN_PW" <<'PY'
import json, sys
json.dump({"project_id": "fb547a3d-7fd0-43a3-9180-092c502060c9", "name": "platinum-eu-regional", "engine": "PostgreSQL-17",
           "user_name": "platinum_admin_eu", "password": sys.argv[2], "node_type": "db-gp-s", "is_ha_cluster": True,
           "disable_backup": False, "tags": ["platinum", "eu-regional"], "volume_type": "sbs_15k",
           "volume_size": 100000000000, "backup_same_region": True, "encryption": {"enabled": True}},
          open(sys.argv[1], "w"))
PY
  chmod 600 "$BODY"
  python3 $Q post "$R/instances" "$BODY" | python3 -c 'import json,sys; d=json.load(sys.stdin); print({k: d.get(k) for k in ("id","name","status","engine","node_type","is_ha_cluster","message","type","details")})'
  rm -f "$BODY"
  ;;
status)
  I=$(iid); [ -n "$I" ] || { echo "no instance"; exit 0; }
  python3 $Q get "$R/instances/$I" | python3 -c '
import json,sys; d=json.load(sys.stdin)
print({k: d.get(k) for k in ("id","name","status","engine","node_type","is_ha_cluster")})
for e in d.get("endpoints") or []: print("endpoint", e.get("ip") or e.get("hostname"), e.get("port"), "lb" if e.get("load_balancer") is not None else ("pn" if e.get("private_network") else "?"))'
  ;;
harden)
  I=$(iid); . "$ENVF"
  echo '{"rules":[{"ip":"51.158.243.127/32","description":"prod CP"}]}' > /root/.eu-acl.json
  python3 $Q put "$R/instances/$I/acls" /root/.eu-acl.json | python3 -c 'import json,sys; d=json.load(sys.stdin); print("acl", [(r.get("ip"), r.get("description")) for r in d.get("rules", [])] or d)'
  rm -f /root/.eu-acl.json
  echo '{"settings":[{"name":"rdb.enable_logical_replication","value":"true"}]}' > /root/.eu-set.json
  python3 $Q post "$R/instances/$I/settings" /root/.eu-set.json | python3 -c 'import json,sys; d=json.load(sys.stdin); print("settings", [(s.get("name"), s.get("value")) for s in d.get("settings", [])] or d)'
  rm -f /root/.eu-set.json
  python3 - /root/.eu-user.json "$PAR_APP_USER" "$PAR_APP_PW" <<'PY'
import json, sys
json.dump({"name": sys.argv[2], "password": sys.argv[3], "is_admin": False}, open(sys.argv[1], "w"))
PY
  chmod 600 /root/.eu-user.json
  python3 $Q post "$R/instances/$I/users" /root/.eu-user.json | python3 -c 'import json,sys; d=json.load(sys.stdin); print("user", d.get("name"), d.get("is_admin"), d.get("message",""))'
  rm -f /root/.eu-user.json
  ;;
rtt)
  I=$(iid); . "$ENVF"
  EP=$(python3 $Q get "$R/instances/$I" | python3 -c 'import json,sys; d=json.load(sys.stdin); e=(d.get("endpoints") or [{}])[0]; print("%s:%s" % (e.get("ip") or e.get("hostname"), e.get("port")))')
  H=${EP%:*}; PORT=${EP#*:}
  export PGPASSWORD="$PAR_ADMIN_PW" PGSSLMODE=require
  for i in $(seq 1 20); do echo "SELECT 1;"; done | sed '1i \\timing on' | psql -X -A -t -q -h "$H" -p "$PORT" -U "$PAR_ADMIN_USER" -d rdb 2>&1 | grep -oE "Time: [0-9.]+" | awk '{print $2}' | sort -n | awk '{a[NR]=$1} END {print "SELECT 1 RTT ms: min", a[1], "p50", a[int(NR/2)+1], "max", a[NR], "n", NR}'
  psql -X -A -t -q -h "$H" -p "$PORT" -U "$PAR_ADMIN_USER" -d rdb -c "select version()" | cut -c1-60
  ;;
esac
