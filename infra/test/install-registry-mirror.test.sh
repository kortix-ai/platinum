#!/usr/bin/env bash
# The Docker Hub mirror's host pieces, without a registry: the input rule
# (install-registry-mirror.sh --firewall against a fake nft), the units'
# wiring, and the upkeep scripts on a fake storage tree (dangling layer links,
# partial repositories, stale tags, the disk cap).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-registry-mirror.sh"
MIRROR="$ROOT/infra/registry-mirror"
UNITS="$ROOT/infra/systemd"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# ─── firewall ────────────────────────────────────────────────────────────────
mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
state="$PT_FAKE_CHAIN"
[ -f "$state" ] || exit 1
case "$*" in
  "-a list chain inet platinum_filter input") awk '{ print $0 " # handle " NR }' "$state" ;;
  "insert rule inet platinum_filter input "*) shift 5; { echo "$*"; cat "$state"; } > "$state.new"; mv "$state.new" "$state" ;;
  "delete rule inet platinum_filter input handle "*) sed -i.bak "${7}d" "$state" ;;
  *) echo "fake nft: unexpected $*" >&2; exit 1 ;;
esac
SH
chmod +x "$TMP/bin/nft"
export PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_CHAIN="$TMP/chain"
printf 'tcp dport { 22, 80, 443 } accept\nct state new drop\n' > "$PT_FAKE_CHAIN"
rule='iifname pt-br0 ip saddr 10.42.0.0/16 tcp dport 5000 ct state new accept comment "pt-registry-mirror"'

"$SCRIPT" --firewall >/dev/null
head -1 "$PT_FAKE_CHAIN" | grep -Fq "$rule" || fail "rule not first: $(cat "$PT_FAKE_CHAIN")"
before="$(cat "$PT_FAKE_CHAIN")"
"$SCRIPT" --firewall >/dev/null
[ "$before" = "$(cat "$PT_FAKE_CHAIN")" ] || fail "second run changed the chain"
PT_REGISTRY_MIRROR_PORT=5001 "$SCRIPT" --firewall >/dev/null
grep -Fq 'tcp dport 5001 ct state new accept comment "pt-registry-mirror"' "$PT_FAKE_CHAIN" || fail "new port not live"
[ "$(grep -c pt-registry-mirror "$PT_FAKE_CHAIN")" = 1 ] || fail "duplicate rules"
# A host installed with a port of its own keeps it when nothing names one.
echo 'REGISTRY_HTTP_ADDR=10.42.0.1:5002' > "$TMP/listen.env"
PT_REGISTRY_MIRROR_LISTEN_ENV="$TMP/listen.env" "$SCRIPT" --firewall >/dev/null
grep -Fq 'tcp dport 5002 ct state new accept comment "pt-registry-mirror"' "$PT_FAKE_CHAIN" || fail "the host's own port was not kept"
rm -f "$PT_FAKE_CHAIN"
"$SCRIPT" --firewall | grep -q 'nothing to open' || fail "missing chain not tolerated"
if PT_REGISTRY_MIRROR_PORT='5000; reboot' "$SCRIPT" --firewall 2>/dev/null; then fail "accepted a bad port"; fi

# ─── units ───────────────────────────────────────────────────────────────────
u="$UNITS/platinum-registry-mirror.service"
grep -q '^ExecStartPre=+/bin/bash /opt/platinum/infra/scripts/install-registry-mirror.sh --firewall$' "$u" || fail "mirror unit does not re-assert the rule"
grep -q '^User=platinum$' "$u" || fail "mirror unit does not run as platinum"
grep -q '^Environment=REGISTRY_HTTP_ADDR=10.42.0.1:5000$' "$u" || fail "mirror unit not on the bridge"
grep -q '^ExecStart=/usr/local/bin/registry serve /opt/platinum/infra/registry-mirror/config.yml$' "$u" || fail "mirror unit config path"
grep -q '^StartLimitIntervalSec=0$' "$u" || fail "mirror unit gives up after a number of tries"
grep -q '^Restart=always$' "$u" && ! grep -q '^StartLimitBurst=' "$u" || fail "mirror unit does not keep trying"
[ "$(grep -A1 'reset-failed platinum-registry-mirror' "$SCRIPT" | grep -c 'restart platinum-registry-mirror')" = 2 ] || fail "an install or a refresh does not clear a mirror that gave up"
# The repositories folder can be entered but not listed by the registry, on the
# path it stores under, and what it can no longer clean up the sweep does.
pre="$(sed -n "s/^ExecStartPre=\/bin\/sh -c '\(.*\)'$/\1/p" "$u")"
[ -n "$pre" ] || fail "mirror unit does not set the repositories folder's mode"
sh -c "${pre//\/var\/platinum\/data/$TMP/data}" && sh -c "${pre//\/var\/platinum\/data/$TMP/data}" || fail "the folder's mode could not be set twice: $pre"
[ "$(ls -ld "$TMP/data/registry-mirror/docker/registry/v2/repositories" | cut -c1-10)" = d-wx--x--x ] || fail "the registry can list its repositories"
grep -A2 '^ *uploadpurging:' "$MIRROR/config.yml" | grep -q 'enabled: false' || fail "the registry still looks for old uploads itself"
grep -q '^ExecStopPost=/bin/systemctl start platinum-registry-mirror$' "$UNITS/platinum-registry-gc.service" || fail "GC does not bring the mirror back"
grep -q 'MIRROR_GC=/bin/systemctl start platinum-registry-gc.service' "$UNITS/platinum-registry-cap.service" || fail "cap does not start the GC unit"
grep -q 'is-active --quiet platinum-registry-gc.service' "$UNITS/platinum-registry-sweep.service" || fail "sweep does not skip a running GC"
grep -q '^ExecStart=/usr/bin/env MIRROR_TAG_MAX_AGE_HOURS=0 /bin/bash /opt/platinum/infra/registry-mirror/mirror-cap.sh$' "$UNITS/platinum-registry-sweep.service" || fail "the sweep does not hold the cap"
[ "$(grep -o 'MIRROR_CAP_PCT=[0-9]*' "$UNITS/platinum-registry-sweep.service")" = "$(grep -o 'MIRROR_CAP_PCT=[0-9]*' "$UNITS/platinum-registry-cap.service")" ] || fail "the sweep and the daily job hold different caps"
for f in "$UNITS"/platinum-registry-*.service "$MIRROR"/box/platinum-registry-gc.service; do
  while read -r p; do
    [ -e "$ROOT/${p#/opt/platinum/}" ] || fail "$(basename "$f") names $p, not in the repo"
  done < <(grep -o '/opt/platinum/[^ ]*' "$f")
done
grep -q '^  ttl: 0$' "$MIRROR/config.yml" || fail "proxy TTL is not off"
grep -q 'blobdescriptor: inmemory' <(grep -v '^ *#' "$MIRROR/config.yml") && fail "in-memory blob descriptor cache is on"
grep -q 'PT_REGISTRY_MIRROR' "$ROOT/infra/scripts/install-runner-cache.sh" || fail "install-runner-cache.sh has no opt-in"

# ─── upkeep scripts on a fake tree ───────────────────────────────────────────
v2="$TMP/store/docker/registry/v2"
hex() { printf '%064d' "$1"; }
blob() { mkdir -p "$v2/blobs/sha256/${1:0:2}/$1"; echo data > "$v2/blobs/sha256/${1:0:2}/$1/data"; }
layer() { mkdir -p "$v2/repositories/$1/_layers/sha256/$2"; printf 'sha256:%s' "$2" > "$v2/repositories/$1/_layers/sha256/$2/link"; }
tag() { mkdir -p "$v2/repositories/$1/_manifests/tags/$2/current"; printf 'sha256:%s' "$(hex 9)" > "$v2/repositories/$1/_manifests/tags/$2/current/link"; }

blob "$(hex 1)"
layer library/ok "$(hex 1)"; tag library/ok latest
layer library/dangling "$(hex 2)"; tag library/dangling latest      # blob 2 is gone
mkdir -p "$v2/repositories/library/partial/_uploads"                 # a pull that never landed

# Dangling layer links: --check reports, a run removes and restarts.
export REGISTRY_V2="$v2"
if bash "$MIRROR/sweep-dangling-layers.sh" --check >/dev/null; then fail "sweep --check missed a dangling link"; fi
out="$(REGISTRY_RESTART="echo restarted" bash "$MIRROR/sweep-dangling-layers.sh")"
grep -q 'restarted' <<<"$out" || fail "sweep did not restart after removing a link"
[ -e "$v2/repositories/library/dangling/_layers/sha256/$(hex 2)/link" ] && fail "dangling link kept"
[ -e "$v2/repositories/library/ok/_layers/sha256/$(hex 1)/link" ] || fail "good link removed"
bash "$MIRROR/sweep-dangling-layers.sh" --check >/dev/null || fail "sweep --check after a sweep"

# Uploads left for a day go, with the sweep unit's own command; newer ones stay.
mkdir -p "$v2/repositories/library/ok/_uploads/old" "$v2/repositories/library/ok/_uploads/new"
touch -t 202001010000 "$v2/repositories/library/ok/_uploads/old"
sh -c "$(sed -n "s/^ExecStart=-\/bin\/sh -c '\(.*\)'$/\1/p" "$UNITS/platinum-registry-sweep.service")"
[ "$(ls "$v2/repositories/library/ok/_uploads")" = new ] || fail "old uploads: $(ls "$v2/repositories/library/ok/_uploads")"

# Partial repositories go; whole ones stay.
bash "$MIRROR/prune-partial-repos.sh" >/dev/null
[ -d "$v2/repositories/library/partial" ] && fail "partial repository kept"
[ -d "$v2/repositories/library/ok" ] || fail "whole repository removed"

# Stale tags: off by default, removed past MIRROR_TAG_MAX_AGE_HOURS.
touch -t 202001010000 "$v2/repositories/library/ok/_manifests/tags/latest/current/link"
bash "$MIRROR/expire-stale-tags.sh" | grep -q 'off' || fail "expire not off by default"
if MIRROR_TAG_MAX_AGE_HOURS=1 bash "$MIRROR/expire-stale-tags.sh" --check >/dev/null; then fail "expire --check missed a stale tag"; fi
MIRROR_TAG_MAX_AGE_HOURS=1 bash "$MIRROR/expire-stale-tags.sh" >/dev/null
[ -d "$v2/repositories/library/ok/_manifests/tags/latest" ] && fail "stale tag kept"
[ -d "$v2/repositories/library/dangling/_manifests/tags/latest" ] || fail "fresh tag removed"

# The cap: under it nothing runs; over it the oldest repositories go and GC runs.
out="$(MIRROR_ROOT="$TMP/store" MIRROR_CAP_KB=100000 MIRROR_GC="echo gc" bash "$MIRROR/mirror-cap.sh")"
grep -q '<= cap' <<<"$out" || fail "cap acted under the cap: $out"
out="$(MIRROR_ROOT="$TMP/store" MIRROR_CAP_KB=0 MIRROR_CAP_ROUNDS=1 MIRROR_GC="echo gc" bash "$MIRROR/mirror-cap.sh")"
grep -q '^gc$' <<<"$out" || fail "cap did not garbage-collect: $out"
grep -q 'dropping library/' <<<"$out" || fail "cap dropped nothing: $out"

echo "install-registry-mirror: ok"
