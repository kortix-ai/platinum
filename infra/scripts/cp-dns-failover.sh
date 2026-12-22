#!/usr/bin/env bash
# cp-dns-failover.sh: runs ON a region's standby control-plane node as platinum-cp-dns-failover.service
# (docs/internal/cp-dns-failover.md). /etc/platinum/cp-failover.env sets NAME, PRIMARY and SELF.
# NAME is a DNS-only A record (Cloudflare). Hosts (CONTROL_PLANE_URL) and clients follow it.
#   - Record on PRIMARY and the primary's /health failed DOWN_N probes in a row, while this
#     node's own CP answers and this node reaches the internet: point the record here.
#   - Record here and the primary healthy UP_N probes in a row (10 min): point it back.
# Probes every PROBE_S. The record's TTL is 60 s. Every change is logged to the journal and $LOG.
# The Cloudflare token is read from caddy's drop-in at start and never printed or passed in argv (curl -K -).
set -uo pipefail
[ -f /etc/platinum/cp-failover.env ] && . /etc/platinum/cp-failover.env
NAME=${NAME:?NAME (the region API name) in /etc/platinum/cp-failover.env}
PRIMARY=${PRIMARY:?PRIMARY (the primary CP public IP)}
SELF=${SELF:?SELF (the public IP of this node)}
PROBE_S=${PROBE_S:-10}
DOWN_N=${DOWN_N:-6}      # 60 s of failed probes
UP_N=${UP_N:-60}         # 10 min of passing probes
LOG=/var/log/platinum-cp-dns-failover.log
DRY=${DRY:-0}
log() { echo "$(date -u +%FT%TZ) $*" | tee -a $LOG; }

TOKEN=$(sed -n 's/^Environment="\{0,1\}CLOUDFLARE_API_TOKEN=\([^"]*\)"\{0,1\}$/\1/p' /etc/systemd/system/caddy.service.d/cf-token.conf | head -1)
[ -n "$TOKEN" ] || { log "no Cloudflare token in caddy's drop-in: not running"; exit 1; }
cf() {  # cf METHOD PATH [JSON]: the token goes in on stdin, never in argv
  local m=$1 p=$2 d=${3:-}
  printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -sS -m 15 -K - -X "$m" -H 'Content-Type: application/json' \
    ${d:+--data "$d"} "https://api.cloudflare.com/client/v4$p"
}
ZONE=$(cf GET "/zones?name=platinum.dev" | jq -r '.result[0].id // empty')
[ -n "$ZONE" ] || { log "zone platinum.dev not readable with this token: not running"; exit 1; }
record() { cf GET "/zones/$ZONE/dns_records?type=A&name=$NAME" | jq -r '.result[0] | "\(.id) \(.content) \(.ttl) \(.proxied)"'; }
point() {  # point IP WHY
  local rid; rid=$(record | awk '{print $1}')
  [ -n "$rid" ] && [ "$rid" != null ] || { log "record $NAME not found: nothing changed"; return 1; }
  if [ "$DRY" = 1 ]; then log "DRY: would point $NAME at $1 ($2)"; return 0; fi
  local out; out=$(cf PATCH "/zones/$ZONE/dns_records/$rid" "{\"content\":\"$1\",\"ttl\":60,\"proxied\":false}")
  if [ "$(echo "$out" | jq -r .success)" = true ]; then log "POINTED $NAME at $1: $2"; else log "PATCH failed: $(echo "$out" | jq -c .errors | cut -c1-200)"; return 1; fi
}
primary_ok() { curl -s -m 5 -o /dev/null -w "%{http_code}" --resolve "$NAME:443:${PROBE_IP:-$PRIMARY}" "https://$NAME/health" | grep -q '^200$'; }
self_ok() { curl -s -m 3 http://127.0.0.1:3000/health | grep -q '"status":"ok"'; }
net_ok() { curl -s -m 5 -o /dev/null https://1.1.1.1/ || curl -s -m 5 -o /dev/null https://www.google.com/; }

read -r _ cur ttl proxied <<<"$(record)"
log "start: $NAME -> $cur (ttl $ttl, proxied $proxied); primary $PRIMARY, self $SELF; down after $DOWN_N x ${PROBE_S}s, back after $UP_N"
down=0 up=0
while true; do
  if primary_ok; then down=0; up=$((up+1)); else up=0; down=$((down+1)); fi
  if [ $((down + up)) -eq 1 ] || [ $(( (down + up) % 30 )) -eq 0 ]; then
    read -r _ cur _ _ <<<"$(record)"
  fi
  if [ "$cur" = "$PRIMARY" ] && [ $down -ge $DOWN_N ]; then
    if self_ok && net_ok; then
      read -r _ cur _ _ <<<"$(record)"
      [ "$cur" = "$PRIMARY" ] && point "$SELF" "primary /health failed $down probes in a row" && cur=$SELF
    else
      [ $((down % DOWN_N)) -eq 0 ] && log "primary down $down probes, but this node is not fit to take over (own CP or internet down): record left on $cur"
    fi
  elif [ "$cur" = "$SELF" ] && [ $up -ge $UP_N ]; then
    read -r _ cur _ _ <<<"$(record)"
    [ "$cur" = "$SELF" ] && point "$PRIMARY" "primary healthy $up probes in a row" && cur=$PRIMARY
  fi
  sleep "$PROBE_S"
done
