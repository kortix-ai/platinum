#!/usr/bin/env bash
# infra/fdb: the box installer's rendered files, the metad env translation,
# the cluster reset's refusals, the backup URL and credentials, and the
# restore's version and verification rules. FoundationDB itself is faked:
# what a real cluster does is the runbook's drill, not this test.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
F="$HERE/fdb"
mkdir -p "$T/bin"

# --- pins and wiring -----------------------------------------------------------
# shellcheck source=infra/fdb/versions.sh
. "$F/versions.sh"
ok=1
for v in FDB_CLIENTS_DEB_SHA256 FDB_SERVER_DEB_SHA256; do [[ "${!v}" =~ ^[0-9a-f]{64}$ ]] || ok=0; done
[[ "$FDB_VERSION" =~ ^7\.3\.[0-9]+$ ]] || ok=0
case "$FDB_CLIENTS_DEB$FDB_SERVER_DEB$FDB_RELEASE_URL" in *"$FDB_VERSION"*"$FDB_VERSION"*"$FDB_VERSION"*) ;; *) ok=0 ;; esac
[ "$ok" = 1 ] && pass "versions.sh pins one 7.3 release, both packages by sha256" || fail "versions.sh pins"
grep -q 'fdb.APIVersion(730)' "$HERE/../hosts/sharedfs/internal/metad/kv_fdb.go" && pass "metad asks for API 730, which a 7.3 client serves" || fail "API version changed: re-check FDB_VERSION"
grep -q 'PT_BUILD_SHAREDFS_FDB' "$HERE/build-host-binaries.sh" && grep -q 'infra/fdb/build-sharedfs-fdb.sh' "$HERE/build-host-binaries.sh" \
  && pass "build-host-binaries.sh builds the fdb variant only when asked" || fail "build-host-binaries wiring"
grep -q 'bash infra/fdb/build-sharedfs-fdb.sh$' "$HERE/../.github/workflows/deploy-hosts.yml" && grep -q 'name: pt-sharedfs-fdb-' "$HERE/../.github/workflows/deploy-hosts.yml" \
  && pass "deploy-hosts builds pt-sharedfs-fdb and keeps it as an artifact" || fail "deploy-hosts wiring"
grep -q 'build-sharedfs-fdb.sh --native' "$HERE/../.github/workflows/tests.yml" && pass "the sharedfs Go lane builds the fdb variant" || fail "tests.yml wiring"
# The host build stays static: no cgo, no fdb tag in the hosts' pt-sharedfs.
grep -q "CGO_ENABLED=0" "$HERE/build-host-binaries.sh" && ! grep -q -- '-tags fdb' "$HERE/build-host-binaries.sh" \
  && pass "the hosts' pt-sharedfs build is unchanged (CGO off, no fdb tag)" || fail "host build touched"
# The fetch refuses a wrong checksum.
printf 'not the package' > "$T/payload"
( FDB_LOG_TAG=t; . "$F/lib.sh"; FDB_RELEASE_URL="file://$T"; fdb_fetch payload 0000000000000000000000000000000000000000000000000000000000000000 "$T/dl" ) >/dev/null 2>&1 \
  && fail "fdb_fetch accepted a wrong sha256" || { [ ! -e "$T/dl/payload" ] && pass "fdb_fetch refuses and discards a download whose sha256 is not the pin" || fail "bad download kept"; }
( FDB_LOG_TAG=t; . "$F/lib.sh"; FDB_RELEASE_URL="file://$T"; fdb_fetch payload "$(fdb_sha256 "$T/payload")" "$T/dl" ) >/dev/null 2>&1 \
  && [ -s "$T/dl/payload" ] && pass "fdb_fetch keeps a download that matches" || fail "good download"

# --- cluster file ------------------------------------------------------------------
line=$(bash "$F/make-cluster-file.sh" 10.0.0.1 10.0.0.2 10.0.0.3)
[[ "$line" =~ ^platinum_sfs_eu:[0-9a-f]{16}@10\.0\.0\.1:4500,10\.0\.0\.2:4500,10\.0\.0\.3:4500$ ]] && pass "make-cluster-file: three coordinators on :4500, a random id" || fail "cluster line: $line"
bash "$F/make-cluster-file.sh" 10.0.0.1 10.0.0.2 >/dev/null 2>&1 && fail "two coordinators accepted" || pass "an even coordinator count is refused"
echo "$line" > "$T/fdb.cluster"

# --- box install, rendered -----------------------------------------------------------
R="$T/render"
out=$(bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --allow-cidr 10.0.0.0/22 --allow-cidr 172.16.0.0/16 \
      --cluster-file "$T/fdb.cluster" --ssh-from 203.0.113.0/24 --ntp ntp.example --render "$R" 2>&1); rc=$?
[ $rc = 0 ] && pass "install-fdb-box --render runs" || fail "render rc=$rc: $out"
C="$R/etc/foundationdb/foundationdb.conf"
cls() { grep -A1 "^\\[fdbserver.$1\\]" "$C" | sed -n 's/^class = //p'; }
classes=$(for p in 4500 4501 4502 4503 4504 4505 4506 4507 4508; do cls $p; done | tr '\n' ' ')
grep -q '^public-address = 10.0.0.2:\$ID$' "$C" && grep -q '^datadir = /var/platinum/data/foundationdb/\$ID$' "$C" \
  && [ "$classes" = "stateless stateless transaction storage storage storage storage storage storage " ] \
  && [ "$(grep -c '^\[fdbserver\.' "$C")" = 9 ] && grep -q '^\[backup_agent.1\]' "$C" \
  && pass "foundationdb.conf: private address, 2 stateless + 1 transaction + 6 storage, one backup agent" || fail "conf: $classes $(cat "$C")"
[ "$(grep -A2 '^\[fdbserver.4502\]' "$C" | sed -n 's/^datadir = //p')" = '/var/platinum/fdblog/foundationdb/$ID' ] \
  && [ "$(grep -c '^datadir = ' "$C")" = 2 ] \
  && pass "the transaction log is on the log disk, every other process on the data disk" || fail "datadirs: $(grep '^datadir' "$C")"
awk '/^\[/{s=$0} s=="[backup_agent]"' "$C" | grep -q '^tls-ca-file = /etc/ssl/certs/ca-certificates.crt$' && pass "the backup agents verify object storage TLS against the system CA bundle" || fail "agent tls-ca-file"
grep -q '^locality-zoneid = ' "$C" && pass "each box is its own zone (double keeps copies on two boxes)" || fail "zoneid"
[ "$(cat "$R/etc/foundationdb/fdb.cluster")" = "$line" ] && pass "the cluster file is installed as given" || fail "cluster file"
N="$R/etc/platinum/fdb-firewall.nft"
grep -q 'tcp dport 4500-4509 ip saddr { 10.0.0.1,10.0.0.2,10.0.0.3 } accept' "$N" && grep -q 'tcp dport 7600-7602 ip saddr { 10.0.0.0/22,172.16.0.0/16 } accept' "$N" \
  && ! grep -q 'tcp dport { 4500-4509, 7600-7602 } ip saddr' "$N" && grep -q 'tcp dport { 4500-4509, 7600-7602 } drop' "$N" \
  && grep -q 'tcp dport 22 ip saddr != { 203.0.113.0/24, 10.0.0.0/22,172.16.0.0/16 } drop' "$N" && grep -q '^delete table inet platinum_fdb' "$N" \
  && pass "firewall: FDB ports from the cluster's boxes only, metad ports from the private CIDRs, SSH from --ssh-from, own table, reloadable" || fail "nft: $(cat "$N")"
if command -v nft >/dev/null 2>&1 && [ "$(id -u)" = 0 ]; then nft -c -f "$N" && pass "the firewall parses (nft -c)" || fail "nft -c"; fi
R4="$T/render4"; bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --allow-cidr 10.0.0.0/22 --cluster-file "$T/fdb.cluster" --fdb-client 10.0.8.2 --render "$R4" >/dev/null 2>&1 \
  && grep -q 'tcp dport 4500-4509 ip saddr { 10.0.0.1,10.0.0.2,10.0.0.3,10.0.8.2 } accept' "$R4/etc/platinum/fdb-firewall.nft" \
  && pass "--fdb-client adds a metad off the FDB boxes to the FDB ports" || fail "--fdb-client: $(cat "$R4/etc/platinum/fdb-firewall.nft" 2>/dev/null)"
bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --allow-cidr 10.0.0.0/22 --cluster-file "$T/fdb.cluster" --fdb-client 10.0.0.0/22 --render "$T/render5" >/dev/null 2>&1 \
  && fail "--fdb-client accepted a CIDR" || pass "--fdb-client takes one address, not a network"
B="$R/etc/platinum/base-firewall.nft"
grep -q 'type filter hook input priority filter; policy drop;' "$B" && grep -q '^    tcp dport 22 ip saddr { 203.0.113.0/24 } accept$' "$B" \
  && grep -q '^    ip saddr { 10.0.0.0/22,172.16.0.0/16 } tcp dport { 4500-4509, 7600-7602 } accept$' "$B" && grep -q '^    ct state established,related accept$' "$B" \
  && grep -q '^delete table inet platinum_base' "$B" \
  && pass "base firewall: input policy drop; SSH from --ssh-from, FDB and metad ports from the private CIDRs; own table, reloadable" || fail "base nft: $(cat "$B")"
if command -v nft >/dev/null 2>&1 && [ "$(id -u)" = 0 ]; then nft -c -f "$B" && pass "the base firewall parses (nft -c)" || fail "nft -c base"; fi
R3="$T/render3"; bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --allow-cidr 10.0.0.0/22 --cluster-file "$T/fdb.cluster" --ssh-from 198.51.100.7/32 --ssh-from 203.0.113.9/32 --render "$R3" >/dev/null 2>&1 \
  && grep -q 'tcp dport 22 ip saddr { 198.51.100.7/32,203.0.113.9/32 } accept' "$R3/etc/platinum/base-firewall.nft" && pass "--ssh-from repeats" || fail "--ssh-from twice"
grep -q '^would run: systemctl restart platinum-.*firewall' "$R/commands.log" && fail "the installer restarts a firewall unit (that restarts fdbserver and metad)" \
  || { grep -q 'reload-or-restart platinum-base-firewall.service' "$R/commands.log" && grep -q 'reload-or-restart platinum-fdb-firewall.service' "$R/commands.log" \
       && pass "the installer reloads the firewalls, never restarts them" || fail "firewall commands: $(cat "$R/commands.log")"; }
for u in base fdb; do
  grep -q "^ExecReload=/usr/sbin/nft -f /etc/platinum/$u-firewall.nft$" "$HERE/systemd/platinum-$u-firewall.service" && grep -q '^Before=foundationdb.service platinum-sharedfs-metad-fdb.service' "$HERE/systemd/platinum-$u-firewall.service" \
    && pass "platinum-$u-firewall.service loads its ruleset before the listeners and can reload it" || fail "platinum-$u-firewall.service"
done
D="$R/etc/systemd/system/foundationdb.service.d/platinum.conf"
grep -q '^RequiresMountsFor=/var/platinum/fdblog /var/platinum/data$' "$D" && pass "fdbserver never starts without both disks" || fail "mount drop-in: $(cat "$D")"
grep -q '^Requires=platinum-base-firewall.service platinum-fdb-firewall.service$' "$D" && grep -q '^After=platinum-base-firewall.service platinum-fdb-firewall.service$' "$D" \
  && pass "fdbserver never starts when a firewall failed to load" || fail "firewall drop-in: $(cat "$D")"
grep -q '^CPUAffinity=0-11 16-27$' "$D" && pass "fdbserver is pinned to cores 0-11 (and their SMT siblings) by default" || fail "fdb cpus: $(cat "$D")"
R2="$T/render2"; bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --allow-cidr 10.0.0.0/22 --cluster-file "$T/fdb.cluster" --fdb-cpus "0-7,16-23" --render "$R2" >/dev/null 2>&1 \
  && grep -q '^CPUAffinity=0-7,16-23$' "$R2/etc/systemd/system/foundationdb.service.d/platinum.conf" && pass "--fdb-cpus sets the pin" || fail "--fdb-cpus"
grep -q '^server ntp.example iburst$' "$R/etc/chrony/sources.d/platinum.sources" && pass "--ntp adds chrony sources" || fail "ntp"
grep -q '^PT_FDB_PRIVATE_IP=10.0.0.2$' "$R/etc/platinum/fdb-box.env" && pass "fdb-box.env names the private IP for the watch" || fail "box env"
# A second render changes nothing.
out2=$(bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --allow-cidr 10.0.0.0/22 --allow-cidr 172.16.0.0/16 \
      --cluster-file "$T/fdb.cluster" --ssh-from 203.0.113.0/24 --ntp ntp.example --render "$R" 2>&1)
echo "$out2" | grep -q 'wrote ' && fail "a second run rewrote files: $out2" || pass "a second run with the same inputs writes nothing (idempotent)"
# A box of another cluster is refused; a cluster file FDB rewrote (coordinators) is kept.
bash "$F/make-cluster-file.sh" 10.9.0.1 10.9.0.2 10.9.0.3 > "$T/other.cluster"
bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --allow-cidr 10.0.0.0/22 --cluster-file "$T/other.cluster" --render "$R" >/dev/null 2>&1 \
  && fail "a cluster file naming another database was accepted" || pass "a box already in another cluster is refused"
printf '%s@10.0.0.1:4500,10.0.0.2:4500,10.0.0.4:4500\n' "${line%%@*}" > "$R/etc/foundationdb/fdb.cluster"
bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --allow-cidr 10.0.0.0/22 --cluster-file "$T/fdb.cluster" --render "$R" >/dev/null 2>&1 \
  && grep -q '10.0.0.4:4500' "$R/etc/foundationdb/fdb.cluster" && pass "a coordinator change FDB wrote into the cluster file is kept" || fail "coordinator rewrite"
for bad in "--private-ip x" "--allow-cidr 10.0.0.0" "--fdb-cpus 0-11;reboot" "--log-dev /dev/x"; do
  # shellcheck disable=SC2086
  bash "$F/install-fdb-box.sh" --private-ip 10.0.0.2 --cluster-file "$T/fdb.cluster" $bad --render "$R" >/dev/null 2>&1 && fail "accepted $bad" || pass "refused: $bad"
done

# --- metad env, rendered -----------------------------------------------------------------
cat > "$T/old-metad.env" <<'EOF'
SFS_PG_DSN=postgres://u:pw@db/x
SFS_PG_CONNS=6
SFS_FILES_TOKEN=tok-secret
S3_ACCESS_KEY=AK
S3_SECRET_KEY=fixture
METAD_ARGS="-allow cred,10.0.0.0/8 -files 0.0.0.0:7602 -chunks /var/platinum/sharedfs/chunks -kv=pg -durability s3 -s3-endpoint https://s3.nl-ams.scw.cloud -s3-bucket b -s3-prefix p -vol-root p/vol -peer http://x:7601 -gc-keep 24h"
EOF
M="$T/mrender"
out=$(bash "$F/install-metad.sh" --private-ip 10.0.0.1 --from-env "$T/old-metad.env" --render "$M" 2>&1); rc=$?
E="$M/etc/platinum/sharedfs-metad-fdb.env"
[ $rc = 0 ] && [ -f "$E" ] && pass "install-metad --render writes the env" || fail "metad render rc=$rc: $out"
want='METAD_ARGS=-kv fdb -cluster /etc/foundationdb/fdb.cluster -listen 10.0.0.1:7600 -http 10.0.0.1:7601 -files 10.0.0.1:7602 -chunks /var/platinum/data/sharedfs/chunks -files-cache /var/platinum/data/sharedfs/files-cache -cache-max 200G -allow cred,10.0.0.0/8 -durability s3 -s3-endpoint https://s3.nl-ams.scw.cloud -s3-bucket b -s3-prefix p -vol-root p/vol -gc-keep 24h'
[ "$(grep '^METAD_ARGS=' "$E")" = "$want" ] && pass "METAD_ARGS: fdb store and this box's addresses; every other flag carried; -peer, -kv=pg, old -chunks/-files dropped" || fail "args: $(grep '^METAD_ARGS=' "$E")"
grep -q '^SFS_FILES_TOKEN=tok-secret$' "$E" && grep -q '^S3_SECRET_KEY=fixture$' "$E" && ! grep -q '^SFS_PG' "$E" \
  && pass "the token and S3 keys are carried, the Postgres settings dropped" || fail "env vars: $(cut -d= -f1 "$E" | tr '\n' ' ')"
[ "$(stat -c %a "$E" 2>/dev/null || stat -f %Lp "$E")" = 600 ] && pass "the env file is 0600" || fail "env mode"
# The secrets are distinctive values matched exactly: the old fixture "SK" matched any output
# that happened to contain those two letters, e.g. a mktemp path (CI 2026-12-03, #3946).
echo "$out" | grep -qF -e 'tok-secret' -e 'fixture' && fail "a secret was printed" || pass "no secret is printed"
# A new installation starts from metad.env.example instead of a running metad's env.
bash "$F/install-metad.sh" --fresh --private-ip 10.0.0.1 --from-env "$F/metad.env.example" --render "$T/mfresh" >/dev/null 2>&1
grep -q -- '-kv fdb .* -allow cred,chunkcred -durability s3 .* -vol-root vol$' "$T/mfresh/etc/platinum/sharedfs-metad-fdb.env" \
  && pass "--fresh renders the example env" || fail "fresh env: $(cat "$T/mfresh/etc/platinum/sharedfs-metad-fdb.env" 2>/dev/null)"
MD="$M/etc/systemd/system/platinum-sharedfs-metad-fdb.service.d/platinum.conf"
grep -q '^CPUAffinity=12-15 28-31$' "$MD" && pass "metad is pinned to cores 12-15 (and their SMT siblings), off fdbserver's" || fail "metad cpus: $(cat "$MD" 2>/dev/null)"
bash "$F/install-metad.sh" --private-ip 10.0.0.1 --from-env "$T/old-metad.env" --cpus x --render "$T/mbad" >/dev/null 2>&1 && fail "--cpus x accepted" || pass "refused: --cpus x"
# --peer: the pair. Rendered from the box's own env (how a running box is paired and
# unpaired) the args come out the same but for -peer.
MP="$T/mpeer"
bash "$F/install-metad.sh" --private-ip 10.0.0.1 --peer 10.0.0.2 --from-env "$T/old-metad.env" --render "$MP" >/dev/null 2>&1
EP="$MP/etc/platinum/sharedfs-metad-fdb.env"
wantp=${want/ -cache-max 200G / -cache-max 200G -peer http:\/\/10.0.0.2:7601 }
[ "$(grep '^METAD_ARGS=' "$EP")" = "$wantp" ] && pass "--peer adds -peer http://<peer>:7601, nothing else changes" || fail "peer args: $(grep '^METAD_ARGS=' "$EP")"
bash "$F/install-metad.sh" --private-ip 10.0.0.1 --peer 10.0.0.2 --from-env "$EP" --render "$T/mpeer2" >/dev/null 2>&1
[ "$(grep '^METAD_ARGS=' "$T/mpeer2/etc/platinum/sharedfs-metad-fdb.env")" = "$wantp" ] && pass "re-rendered from the paired env: unchanged (one -peer)" || fail "re-pair: $(grep '^METAD_ARGS=' "$T/mpeer2/etc/platinum/sharedfs-metad-fdb.env")"
bash "$F/install-metad.sh" --private-ip 10.0.0.1 --from-env "$EP" --render "$T/munpair" >/dev/null 2>&1
[ "$(grep '^METAD_ARGS=' "$T/munpair/etc/platinum/sharedfs-metad-fdb.env")" = "$want" ] && pass "re-rendered from the paired env without --peer: today's args (rollback)" || fail "unpair: $(grep '^METAD_ARGS=' "$T/munpair/etc/platinum/sharedfs-metad-fdb.env")"
# with sharedfs TLS on (-tls-pins kept), the peer is reached over https and the TLS flags are kept
sed 's|-gc-keep 24h"|-gc-keep 24h -tls prefer -tls-pins /etc/platinum/sharedfs-tls/pins.pem"|' "$T/old-metad.env" > "$T/tls-metad.env"
bash "$F/install-metad.sh" --private-ip 10.0.0.1 --peer 10.0.0.2 --from-env "$T/tls-metad.env" --render "$T/mtls" >/dev/null 2>&1
wantt="${want/ -cache-max 200G / -cache-max 200G -peer https:\/\/10.0.0.2:7601 } -tls prefer -tls-pins /etc/platinum/sharedfs-tls/pins.pem"
[ "$(grep '^METAD_ARGS=' "$T/mtls/etc/platinum/sharedfs-metad-fdb.env")" = "$wantt" ] && pass "--peer with -tls-pins: -peer https://<peer>:7601, the TLS flags kept" || fail "tls peer args: $(grep '^METAD_ARGS=' "$T/mtls/etc/platinum/sharedfs-metad-fdb.env")"
# the pins named in the env file instead of the flags: the same https peer
{ cat "$T/old-metad.env"; echo 'SFS_TLS_PINS=/etc/platinum/sharedfs-tls/pins.pem'; } > "$T/tlsenv-metad.env"
bash "$F/install-metad.sh" --private-ip 10.0.0.1 --peer 10.0.0.2 --from-env "$T/tlsenv-metad.env" --render "$T/mtlsenv" >/dev/null 2>&1
grep -q -- '-peer https://10.0.0.2:7601' "$T/mtlsenv/etc/platinum/sharedfs-metad-fdb.env" && grep -q '^SFS_TLS_PINS=/etc/platinum/sharedfs-tls/pins.pem$' "$T/mtlsenv/etc/platinum/sharedfs-metad-fdb.env" \
  && pass "--peer with SFS_TLS_PINS in the env: -peer https://<peer>:7601, the line kept" || fail "tls env peer: $(grep -E '^(METAD_ARGS|SFS_TLS)' "$T/mtlsenv/etc/platinum/sharedfs-metad-fdb.env")"
for bad in "--peer x" "--peer 10.0.0.1"; do
  # shellcheck disable=SC2086
  bash "$F/install-metad.sh" --private-ip 10.0.0.1 --from-env "$T/old-metad.env" $bad --render "$T/mbad" >/dev/null 2>&1 && fail "accepted $bad" || pass "refused: $bad"
done
U="$HERE/systemd/platinum-sharedfs-metad-fdb.service"
grep -q '^ExecStartPre=/usr/bin/test -f /etc/platinum/sharedfs-metad-fdb.copied$' "$U" && grep -q '^ExecStart=/usr/local/bin/pt-sharedfs metad \$METAD_ARGS$' "$U" \
  && pass "the metad unit refuses to start before the store is copied in" || fail "metad unit guard"
grep -q '^Requires=platinum-base-firewall.service platinum-fdb-firewall.service$' "$U" && grep -q '^After=.*platinum-base-firewall.service platinum-fdb-firewall.service' "$U" \
  && pass "metad never starts when a firewall failed to load" || fail "metad firewall deps"

# --- reset ------------------------------------------------------------------------------
# A fake ssh runs the remote script here; fdbcli and systemctl are fakes.
cat > "$T/bin/ssh" <<EOF
#!/usr/bin/env bash
box=\$1; shift; [ "\$1" = sudo ] && shift
echo "\$box" >> "$T/ssh.boxes"
[ -f "$T/ssh_down.\$box" ] && { echo "ssh: connect to host \$box: Connection refused" >&2; exit 255; }
PATH="$T/bin:\$PATH" PT_FDB_DATA_DIR="$T/data/\$box" PT_FDB_LOG_DIR="$T/log/\$box" PT_FDB_CLUSTER_FILE="$T/clusters/\$box" "\$@"
EOF
cat > "$T/bin/fdbcli" <<EOF
#!/usr/bin/env bash
a="\$*"; printf '%s\n' "\$a" >> "$T/fdbcli.calls"
case "\$a" in
  *"status json"*) cat "$T/status" ;;
  *getrangekeys*)
    if [ -f "$T/fail-range" ] && [ "\$(grep -c getrangekeys "$T/fdbcli.calls")" = "\$(cat "$T/fail-range")" ]; then exit 42; fi
    [ ! -f "$T/keys" ] || cat "$T/keys" ;;
  *"configure new double ssd"*) echo "Database created" ;;
  *getversion*) cat "$T/version" ;;
  *"get \"\\\\x01platinum/backup-canary\""*) printf "\\\`\\\\x01platinum/backup-canary' is \\\`%s'\n" "\$(cat "$T/canary")" ;;
  *advanceversion*) echo "\${a##*advanceversion }" | cut -d' ' -f1 > "$T/version" ;;
esac
exit 0
EOF
cat > "$T/bin/systemctl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/systemctl.calls"
if [ "\$1" = is-active ]; then
  [ -f "$T/systemctl_broken" ] && exit 1
  if [ -f "$T/metad_active" ]; then echo active; exit 0; fi
  echo inactive; exit 3
fi
exit 0
EOF
chmod +x "$T/bin/"*
avail='{"client":{"database_status":{"available":true}},"cluster":{"configuration":{"redundancy_mode":"double"},"layers":{"backup":{"instances_running":3}}}}'
reset_run() { PATH="$T/bin:$PATH" PT_FDB_SSH="$T/bin/ssh" bash "$F/fdb-reset.sh" --boxes a,b,c "$@" 2>&1; }
prep_reset() { rm -f "$T/ssh.boxes" "$T/fdbcli.calls" "$T/systemctl.calls" "$T/metad_active" "$T/systemctl_broken" "$T/keys" "$T"/ssh_down.*; echo "$avail" > "$T/status"; echo 12345 > "$T/version"
  mkdir -p "$T/clusters"; for b in a b c; do cp "$T/fdb.cluster" "$T/clusters/$b"; done
  for b in a b c; do mkdir -p "$T/data/$b/foundationdb/4503" "$T/log/$b/foundationdb/4502"; echo x > "$T/data/$b/foundationdb/4503/storage.redwood"; echo x > "$T/log/$b/foundationdb/4502/log.fdq"; done; }
prep_reset; out=$(reset_run); [ -d "$T/data/a/foundationdb/4503" ] && echo "$out" | grep -q 'yes-wipe-fdb-cluster' && pass "reset refuses without --yes-wipe-fdb-cluster" || fail "reset flag: $out"
prep_reset; touch "$T/metad_active"; out=$(reset_run --yes-wipe-fdb-cluster); [ -d "$T/data/a/foundationdb/4503" ] && echo "$out" | grep -q 'runs platinum-sharedfs-metad-fdb' && pass "reset refuses while a metad serves the cluster" || fail "reset metad: $out"
prep_reset; printf '\nRange limited to 1 keys\n`\\x02sfs\\x00\\x02v\\x00'"'"'\n' > "$T/keys"; out=$(reset_run --yes-wipe-fdb-cluster)
[ -d "$T/data/b/foundationdb/4503" ] && echo "$out" | grep -q 'holds sharedfs keys' && pass "reset refuses a cluster holding sharedfs keys" || fail "reset keys: $out"
grep -q 'getrangekeys "\\x02" "\\x03" 1' "$T/fdbcli.calls" && pass "the key check reads the metad tuple-string range [\\x02, \\x03)" || fail "range: $(cat "$T/fdbcli.calls")"
prep_reset; echo 'not json' > "$T/status"; out=$(reset_run --yes-wipe-fdb-cluster); [ -d "$T/data/c/foundationdb/4503" ] && echo "$out" | grep -q 'cannot prove' && pass "reset refuses a cluster it cannot read" || fail "reset unreadable: $out"
untouched() { for b in a b c; do [ -e "$T/data/$b/foundationdb/4503/storage.redwood" ] && [ -e "$T/log/$b/foundationdb/4502/log.fdq" ] || return 1; done
  ! grep -q 'stop foundationdb' "$T/systemctl.calls" 2>/dev/null; }
prep_reset; cp "$T/other.cluster" "$T/clusters/c"; out=$(reset_run --yes-wipe-fdb-cluster)
untouched && echo "$out" | grep -q 'mixes clusters' && pass "reset refuses a box list that mixes clusters, and wipes no box" || fail "reset mixed: $out"
prep_reset; rm -f "$T/clusters/b"; out=$(reset_run --yes-wipe-fdb-cluster)
untouched && echo "$out" | grep -q 'b: no cluster file' && pass "reset refuses when a box has no cluster file, and wipes no box" || fail "reset no cluster file: $out"
prep_reset; touch "$T/ssh_down.c"; out=$(reset_run --yes-wipe-fdb-cluster)
untouched && echo "$out" | grep -q 'c: cannot read the box' && pass "reset refuses when a box cannot be reached, and wipes no box" || fail "reset unreachable: $out"
prep_reset; touch "$T/systemctl_broken"; out=$(reset_run --yes-wipe-fdb-cluster)
untouched && echo "$out" | grep -q 'cannot read the state of platinum-sharedfs-metad-fdb' && pass "reset counts an unreadable metad state as running" || fail "reset systemctl: $out"
prep_reset; for b in a b c; do mkdir -p "$T/etc"; done; out=$(reset_run --yes-wipe-fdb-cluster); rc=$?
[ $rc = 0 ] && [ ! -e "$T/data/a/foundationdb/4503" ] && [ ! -e "$T/data/c/foundationdb/4503" ] && [ ! -e "$T/log/b/foundationdb/4502" ] \
  && grep -q 'configure new double ssd-redwood-1 logs=3 commit_proxies=2 grv_proxies=1 resolvers=1' "$T/fdbcli.calls" \
  && [ "$(grep -c 'stop foundationdb' "$T/systemctl.calls")" = 3 ] && echo "$out" | grep -q '12345' \
  && pass "an empty cluster is wiped on every box (data and log disk), configured anew with the lab layout's roles, and its version printed" || fail "reset: rc=$rc $out $(cat "$T/fdbcli.calls")"

# --- backup -------------------------------------------------------------------------------
cat > "$T/backup.env" <<'EOF'
FDB_BACKUP_ACCESS_KEY=SCWKEY123
FDB_BACKUP_SECRET_KEY=very-secret
FDB_BACKUP_BUCKET=platinum-fdb-backup
EOF
chmod 600 "$T/backup.env"
printf '[backup_agent]\ncommand = /usr/lib/foundationdb/backup_agent/backup_agent\n\n[backup_agent.1]\n' > "$T/fdb.conf"
cat > "$T/bin/fdbbackup" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/fdbbackup.calls"
printf '%s\n' "\${FDB_TLS_CA_FILE:-unset}" > "$T/fdbbackup.ca"
env | grep -c very-secret >> "$T/fdbbackup.envsecret"
[ "\$1" = status ] && cat "$T/bstatus" 2>/dev/null
# A started backup reads restorable when $T/restorable_after_start exists.
[ "\$1" = start ] && [ -f "$T/restorable_after_start" ] && echo "The backup on tag \\\`default' is restorable but continuing to blobstore://..." > "$T/bstatus"
exit 0
EOF
# jq logs its arguments and environment, then runs as itself.
realjq=$(command -v jq)
mkdir -p "$T/jqwrap"
cat > "$T/jqwrap/jq" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/jq.args"; env >> "$T/jq.args"
exec "$realjq" "\$@"
EOF
chmod +x "$T/bin/fdbbackup" "$T/jqwrap/jq"
bk() { PATH="$T/jqwrap:$PATH" PT_FDB_BACKUP_WAIT_S=0 PT_FDB_BACKUP_ENV="$T/backup.env" PT_FDB_BLOB_CREDS="$T/creds.json" PT_FDB_CONF="$T/fdb.conf" PT_FDBBACKUP="$T/bin/fdbbackup" \
       PT_FDB_BACKUP_SKIP_MODE_CHECK=1 PT_FDB_BACKUP_SKIP_CHOWN=1 bash "$F/fdb-backup.sh" "$@" 2>&1; }
[ "$(bk url)" = 'blobstore://SCWKEY123@s3.nl-ams.scw.cloud/platinum-sfs-eu?bucket=platinum-fdb-backup&region=nl-ams' ] \
  && pass "the backup URL: key@nl-ams endpoint, container, bucket, region; no secret" || fail "url: $(bk url)"
out=$(bk setup)
jq -e '.accounts["SCWKEY123@s3.nl-ams.scw.cloud"].secret == "very-secret"' "$T/creds.json" >/dev/null && [ "$(stat -c %a "$T/creds.json" 2>/dev/null || stat -f %Lp "$T/creds.json")" = 400 ] \
  && pass "setup writes the agents' credentials file (key@host account, 0400)" || fail "creds"
sect=$(awk '/^\[/{s=$0} s=="[backup_agent]"' "$T/fdb.conf")
echo "$sect" | grep -q "^blob-credentials = $T/creds.json$" && echo "$sect" | grep -q '^tls-ca-file = /etc/ssl/certs/ca-certificates.crt$' \
  && pass "setup points [backup_agent] at it and at the CA bundle the object storage TLS is verified against" || fail "conf: $(cat "$T/fdb.conf")"
bk setup >/dev/null; [ "$(grep -c '^blob-credentials' "$T/fdb.conf")" = 1 ] && [ "$(grep -c '^tls-ca-file' "$T/fdb.conf")" = 1 ] && pass "setup twice adds them once" || fail "setup idempotent"
echo "$out" | grep -q very-secret && fail "setup printed the secret" || pass "setup prints no secret"
[ -s "$T/jq.args" ] && ! grep -q very-secret "$T/jq.args" && pass "setup hands the secret to jq on stdin: not in its arguments or environment" || fail "secret in jq argv/env"
rm -f "$T/fdbbackup.calls"; echo "No previous backups found." > "$T/bstatus"; bk start >/dev/null
grep -q -- "^start -C .* -t default -d blobstore://SCWKEY123@s3.nl-ams.scw.cloud/platinum-sfs-eu?bucket=platinum-fdb-backup&region=nl-ams -s 3600 -z --blob-credentials $T/creds.json$" "$T/fdbbackup.calls" \
  && ! grep -q '^modify' "$T/fdbbackup.calls" \
  && pass "start: continuous (-z), the first snapshot over an hour, the agents' credentials; not widened before restorable" || fail "start: $(cat "$T/fdbbackup.calls")"
[ "$(cat "$T/fdbbackup.ca")" = /etc/ssl/certs/ca-certificates.crt ] && pass "fdbbackup runs with FDB_TLS_CA_FILE set to the system CA bundle" || fail "ca: $(cat "$T/fdbbackup.ca")"
bk daily >/dev/null 2>&1 && fail "daily widened a backup that is not restorable" || pass "daily refuses until the backup is restorable"
rm -f "$T/fdbbackup.calls"; echo "No previous backups found." > "$T/bstatus"; touch "$T/restorable_after_start"; bk start >/dev/null; rm -f "$T/restorable_after_start"
grep -q -- '^modify -C .* -t default -s 86400 --active-snapshot-interval 86400$' "$T/fdbbackup.calls" \
  && pass "once restorable, start widens the snapshots to daily, the running one included" || fail "widen: $(cat "$T/fdbbackup.calls")"
rm -f "$T/fdbbackup.calls"; echo "The backup on tag \`default' is restorable but continuing to blobstore://..." > "$T/bstatus"; bk start >/dev/null
! grep -q '^start' "$T/fdbbackup.calls" && pass "start leaves a running backup alone" || fail "start twice"
rm -f "$T/fdbbackup.calls"; bk expire >/dev/null
[ -s "$T/fdbbackup.envsecret" ] && ! grep -qv '^0$' "$T/fdbbackup.envsecret" && pass "fdbbackup never inherits the backup secret" || fail "fdbbackup env has the secret"
grep -q '^modify .* -s 86400 ' "$T/fdbbackup.calls" && grep -q -- '--delete-before-days 14 --min-restorable-days 7$' "$T/fdbbackup.calls" && ! grep -q -- ' -f\b\|--force' "$T/fdbbackup.calls" \
  && pass "expire (daily) keeps snapshots daily, keeps 14 days and never forces below 7 restorable" || fail "expire: $(cat "$T/fdbbackup.calls")"
chmod 644 "$T/backup.env"
PT_FDB_BACKUP_ENV="$T/backup.env" bash "$F/fdb-backup.sh" url >/dev/null 2>&1 && fail "a world-readable env file was accepted" || pass "an env file that is not root 0600 is refused"
chmod 600 "$T/backup.env"

# --- restore --------------------------------------------------------------------------------
cat > "$T/bin/fdbrestore" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/fdbrestore.calls"
case "\$*" in
  *" --incremental "*) [ ! -e "$T/replay-error" ] || exit 1 ;;
  *" -w") if [ -f "$T/next" ]; then cp "$T/next" "$T/restorable"; echo $((1794400000 + 1800 - 60)) > "$T/canary"; fi ;;
esac
case "\$*" in *" -n"*) echo "Backup can be used to restore to version \$(cat "$T/restorable")" ;; esac
exit 0
EOF
cat > "$T/bin/pt-sharedfs" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/sfs.calls"
case "\$*" in
  *" -verify "*)
    [ "\$S3_ACCESS_KEY:\$S3_SECRET_KEY" = "AKX:SKX" ] && echo "keys in env" >> "$T/sfs.calls"
    m=\$(cat "$T/missing")
    [ "\$m" = 0 ] || echo "reach verify: unreadable: v1 abc: no recipe" >&2
    echo "reach verify: inodes=\$(cat "$T/inodes") chunks=40 blobs=2 read=40 missing=\$m" >&2
    [ "\$m" = 0 ] ;;
  *) echo "reach all: inodes=\$(cat "$T/inodes") list_blocks=3 chunks=40" >&2 ;;
esac
EOF
chmod +x "$T/bin/fdbrestore" "$T/bin/pt-sharedfs"
NOWU=1794400000
# Simulate a slow restore without sleeping. Only the blocking restore advances time.
cat > "$T/bin/date" <<EOF
#!/usr/bin/env bash
if grep -q -- ' -w$' "$T/fdbrestore.calls" 2>/dev/null; then echo $((NOWU + 1800)); else echo $NOWU; fi
EOF
chmod +x "$T/bin/date"
rs() { PATH="$T/bin:$PATH" PT_FDB_BACKUP_ENV="$T/backup.env" PT_FDB_BLOB_CREDS="$T/creds.json" PT_FDB_BACKUP_SKIP_MODE_CHECK=1 \
       PT_FDBCLI="$T/bin/fdbcli" PT_FDBRESTORE="$T/bin/fdbrestore" PT_FDB_RESTORE_NOW= \
       bash "$F/fdb-restore.sh" --dest-cluster-file "$T/fdb.cluster" --sharedfs-bin "$T/bin/pt-sharedfs" --metad-env "$T/metad.env" "$@" 2>&1; }
prep_rs() { rm -f "$T/next" "$T/replay-error" "$T/fdbrestore.calls" "$T/sfs.calls" "$T/fdbcli.calls" "$T/keys"; echo "$avail" > "$T/status"; echo 5000000 > "$T/version"
            echo 90000000000 > "$T/restorable"; echo $((NOWU - 120)) > "$T/canary"; echo 1500 > "$T/inodes"; echo 0 > "$T/missing"
            printf '%s\n' 'METAD_ARGS="-kv fdb -s3-endpoint https://s3.example -s3-region fr-par -s3-bucket bkt -s3-prefix t/ -vol-root=r/vol -durability s3"' \
              'S3_ACCESS_KEY=AKX' 'S3_SECRET_KEY=SKX' > "$T/metad.env"; }
prep_rs; out=$(rs --expect-min-inodes 1000); rc=$?
[ $rc = 0 ] && echo "$out" | grep -q 'restored to version 90000000000 and verified' && pass "a 30-minute restore checks freshness at the resolved restore point" || fail "restore: rc=$rc $out"
grep -q -- '-v 90000000000 -w$' "$T/fdbrestore.calls" && pass "it restores to exactly the version the dry run resolved, and waits" || fail "restore args: $(cat "$T/fdbrestore.calls")"
grep -q 'advanceversion 90100000000' "$T/fdbcli.calls" && pass "then advances the version clock to V + 1e8" || fail "advance: $(cat "$T/fdbcli.calls")"
grep -q 'writemode on; clear "\\x01platinum/backup-canary"' "$T/fdbcli.calls" && pass "it clears the destination's own canary before restoring" || fail "canary clear"
grep -q -- '^metad-reach -kv fdb -cluster .* -all -count$' "$T/sfs.calls" && pass "it walks the restored store with metad-reach" || fail "reach: $(cat "$T/sfs.calls" 2>/dev/null)"
for range in 1 2; do
  prep_rs; echo "$range" > "$T/fail-range"; out=$(rs); rc=$?; rm "$T/fail-range"
  [ "$rc" != 0 ] && [[ "$out" == *"could not check"* ]] && ! grep -q 'writemode' "$T/fdbcli.calls" && [ ! -f "$T/fdbrestore.calls" ] \
    && pass "a failed read of range $range stops before any write or restore" || fail "failed range $range: rc=$rc"
done
prep_rs; echo 95000000000 > "$T/version"; out=$(rs); ! grep -q -- '-w$' "$T/fdbrestore.calls" 2>/dev/null && echo "$out" | grep -q 'not fresh' \
  && pass "a destination already past the restore version is refused before restoring" || fail "stale dest: $out"
prep_rs; printf '`\\x02sfs\\x00'"'"'\n' > "$T/keys"; out=$(rs); echo "$out" | grep -q 'holds keys' && ! grep -q -- ' -w$' "$T/fdbrestore.calls" 2>/dev/null \
  && pass "a destination holding keys is refused" || fail "non-empty dest: $out"
prep_rs; echo '{"client":{"database_status":{"available":true}},"cluster":{"layers":{}}}' > "$T/status"; out=$(rs); echo "$out" | grep -q 'no backup_agent' \
  && pass "a destination without backup agents is refused" || fail "no agents: $out"
prep_rs; echo 92000000000 > "$T/next"; out=$(rs --catch-up-latest); rc=$?
[ "$rc" = 0 ] && grep -q -- '--incremental --begin-version 90000000000 -v 92000000000 -w$' "$T/fdbrestore.calls" \
  && grep -q 'advanceversion 92100000000' "$T/fdbcli.calls" && echo "$out" | grep -q 'canary is 60 s older' \
  && pass "latest catch-up applies only newer logs and verifies the new point" || fail "catch-up: $out"
prep_rs; echo 92000000000 > "$T/next"; touch "$T/replay-error"; out=$(rs --catch-up-latest); rc=$?
[ "$rc" != 0 ] && ! grep -q advanceversion "$T/fdbcli.calls" && pass "failed replay stops before version advance" || fail "failed replay: $out"
prep_rs; out=$(rs --catch-up-latest --version 90000000000); rc=$?
[ "$rc" != 0 ] && [ ! -e "$T/fdbrestore.calls" ] && pass "a pinned restore cannot move forward" || fail "pinned replay: $out"
prep_rs; echo $((NOWU + 3600)) > "$T/canary"; out=$(rs); rc=$?
[ "$rc" != 0 ] && [[ "$out" == *"newer than the restore point"* && "$out" != *"and verified"* ]] \
  && pass "a canary from the future fails verification" || fail "future canary: rc=$rc"
prep_rs; echo $((NOWU - 4000)) > "$T/canary"; out=$(rs); [ "$(echo "$out" | grep -c FAIL)" = 1 ] && echo "$out" | grep -q 'FAIL the canary is 4000 s older' \
  && pass "a restore older than --max-canary-age fails verification" || fail "old canary: $out"
prep_rs; echo 10 > "$T/inodes"; out=$(rs --expect-min-inodes 1000); echo "$out" | grep -q 'FAIL metad-reach found 10 inodes' && pass "too few inodes fails verification" || fail "inodes: $out"
prep_rs; out=$(rs); grep -q -- '^metad-reach -kv fdb -cluster .* -all -verify -verify-read 2000 -s3-endpoint https://s3.example -s3-region fr-par -s3-bucket bkt -s3-prefix t/ -vol-root r/vol$' "$T/sfs.calls" \
  && grep -qx 'keys in env' "$T/sfs.calls" && ! grep -q 'AKX\|SKX' <(echo "$out"; grep -v 'keys in env' "$T/sfs.calls") \
  && pass "it checks the chunks with metad's bucket settings, the keys in the environment only" || fail "verify args: $(cat "$T/sfs.calls") $out"
prep_rs; echo 3 > "$T/missing"; out=$(rs); rc=$?
[ $rc != 0 ] && echo "$out" | grep -q 'FAIL chunks the restored history names cannot be read' && ! echo "$out" | grep -q 'and verified' \
  && pass "a restore whose metadata names chunks the bucket no longer holds fails verification" || fail "missing chunks: rc=$rc $out"
prep_rs; out=$(rs --metadata-only); rc=$?
[ $rc = 0 ] && ! grep -q -- '-verify' "$T/sfs.calls" && echo "$out" | grep -q 'metadata verified only (chunks not checked)' \
  && pass "--metadata-only skips the chunk check and says so" || fail "metadata only: rc=$rc $out"
prep_rs; rm -f "$T/metad.env"; out=$(rs); rc=$?
[ $rc != 0 ] && echo "$out" | grep -q 'metad-env .* is missing' && ! [ -f "$T/fdbrestore.calls" ] \
  && pass "without metad's env file the restore is refused before it starts" || fail "no env: rc=$rc $out"

for s in "$F"/*.sh; do bash -n "$s" || fail "bash -n $s"; done
if command -v shellcheck >/dev/null 2>&1; then
  (cd "$HERE/.." && shellcheck -x infra/fdb/*.sh) && pass "shellcheck infra/fdb/*.sh" || fail "shellcheck"
fi
echo "fdb-scripts: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
