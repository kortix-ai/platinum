#!/usr/bin/env bash
# egress-shape.sh must shape ONLY public egress at PT_PUBLIC_EGRESS_MBIT. On prod, the private
# network (pn2832: CP<->agent, L2 cache, Postgres) is an 802.1Q VLAN on the same NIC as the
# public address and is not under the provider's ~1.05 Gb/s public cap, so a VLAN-tagged frame
# or a packet to a non-internet destination must never reach the shaper. Untagged IPv4/IPv6 to
# the internet (S3, guests' masqueraded egress) must. It must also remove only its own tree when
# the setting goes away, refuse nonsense values without touching the NIC, fall back to the
# kernel default when tc fails part-way, and run on every host-agent start.
# Without the shaper, a policed uplink drops the GET requests and ACKs of a resume beside a
# snapshot push (1.5-2.9% retransmits, 2026-10-18). Without the classifier, enabling it would
# throttle the CP, the L2 cache and Postgres.
#
# Fake ip/tc/modprobe drive everything except the last section. That section runs the script
# against the real kernel in two network namespaces and counts packets per band; it needs root
# on Linux (sudo bash infra/test/egress-shape.test.sh) and says "skip" otherwise.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../scripts/egress-shape.sh"
UNIT="$HERE/../systemd/platinum-host-agent.service"
NETMETER="$HERE/../../hosts/host-agent/cmd/host-agent/netmeter.go"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

T=$(mktemp -d)
NSA=""; NSB=""
cleanup() {
  [ -n "$NSA" ] && ip netns del "$NSA" 2>/dev/null
  [ -n "$NSB" ] && ip netns del "$NSB" 2>/dev/null
  rm -rf "$T"
}
trap cleanup EXIT
mkdir -p "$T/bin"
cat > "$T/bin/ip" <<'EOF'
#!/bin/sh
[ -f "$FAKE/noroute" ] && exit 2
case "$*" in
  *"-6 route get"*) d=$(cat "$FAKE/dev6" 2>/dev/null || echo eth9); echo "2001:4860:4860::8888 from :: via fe80::1 dev $d proto ra src 2001:db8::2 metric 100" ;;
  *) echo "1.1.1.1 via 10.0.0.1 dev eth9 src 10.0.0.2 uid 0 \    cache" ;;
esac
EOF
# Stateful enough for the script: the root it reports follows what was replaced or deleted,
# and any call containing the text in $FAKE/fail exits 1.
cat > "$T/bin/tc" <<'EOF'
#!/bin/sh
echo "tc $*" >> "$FAKE/calls"
if [ -s "$FAKE/fail" ] && case "$*" in *"$(cat "$FAKE/fail")"*) true ;; *) false ;; esac; then
  echo "RTNETLINK answers: No such file or directory" >&2; exit 1
fi
case "$*" in
  "qdisc show dev eth9 root") cat "$FAKE/root" ;;
  "qdisc replace dev eth9 root handle e5: prio "*) echo "qdisc prio e5: root refcnt 2 bands 2 priomap 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1" > "$FAKE/root" ;;
  "qdisc del dev eth9 root") echo "qdisc mq 0: root" > "$FAKE/root" ;;
esac
EOF
printf '#!/bin/sh\necho "modprobe $*" >> "$FAKE/calls"\n' > "$T/bin/modprobe"
chmod +x "$T/bin/"*

run() {  # $1 = root qdisc line, $2 = host.env content; rest = extra env. Sets out, rc, calls.
  rm -f "$T/calls" "$T/fail" "$T/dev6"; : > "$T/calls"
  [ -n "${FAIL_AT:-}" ] && printf '%s' "$FAIL_AT" > "$T/fail"
  printf '%s\n' "$1" > "$T/root"
  printf '%s\n' "$2" > "$T/host.env"
  shift 2
  set +e
  out=$(env -u PT_PUBLIC_EGRESS_MBIT FAKE="$T" PT_IP_BIN="$T/bin/ip" PT_TC_BIN="$T/bin/tc" PT_MODPROBE_BIN="$T/bin/modprobe" \
        PT_HOST_ENV_FILE="$T/host.env" "$@" bash "$SCRIPT" 2>&1)
  rc=$?
  set -e
  calls=$(grep -v 'qdisc show' "$T/calls" || true)
}
OURS="qdisc prio e5: root refcnt 2 bands 2 priomap 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1"
LEGACY="qdisc cake 8001: root refcnt 2 bandwidth 900Mbit besteffort"

echo "── shaping from host.env"
run "qdisc mq 0: root" "PT_CAS_COMPRESS=zstd
PT_PUBLIC_EGRESS_MBIT=900"
[ $rc = 0 ] && echo "$calls" | grep -qx 'tc qdisc replace dev eth9 root handle e5: prio bands 2 priomap 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1' \
  && pass "classful root on the default-route NIC: 2-band prio, every priority mapped to band 2 (unshaped)" || fail "root" "rc=$rc calls=$calls out=$out"
echo "$calls" | grep -qx 'tc qdisc replace dev eth9 parent e5:1 handle e51: cake bandwidth 900mbit besteffort' \
  && pass "band 1 (strict priority, capped by its own shaper so it cannot starve band 2) is cake at 900mbit" || fail "cake band" "$calls"
echo "$calls" | grep -qx 'tc qdisc replace dev eth9 parent e5:2 handle e52: fq_codel' \
  && pass "band 2 is fq_codel with no rate (the kernel default's discipline, unshaped)" || fail "unshaped band" "$calls"
echo "$out" | grep -q 'eth9 public egress shaped to 900' && pass "says what it did" || fail "report" "$out"
cp "$T/calls" "$T/shaped.calls"

run "qdisc mq 0: root" 'PT_PUBLIC_EGRESS_MBIT="950"'
echo "$calls" | grep -q 'cake bandwidth 950mbit' && pass "quoted value in host.env" || fail "quoted" "$calls"

run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=900" PT_PUBLIC_EGRESS_MBIT=800
echo "$calls" | grep -q 'cake bandwidth 800mbit' && pass "the unit's environment wins over a re-read of host.env" || fail "env wins" "$calls"

run "$OURS" "PT_PUBLIC_EGRESS_MBIT=950"
! echo "$calls" | grep -q 'qdisc del' && echo "$calls" | grep -q 'qdisc replace dev eth9 parent e5:1 handle e51: cake bandwidth 950mbit' \
  && [ "$(echo "$calls" | grep -c 'filter add .* prio 5 ')" = 1 ] \
  && echo "$calls" | grep -qx 'tc filter del dev eth9 parent e5:' \
  && pass "already shaped: changed in place (never deleted first), filters rebuilt once, not stacked" || fail "idempotent" "$calls"

run "$LEGACY" "PT_PUBLIC_EGRESS_MBIT=900"
! echo "$calls" | grep -q 'qdisc del' && echo "$calls" | grep -q 'root handle e5: prio' \
  && pass "#1687's bare cake root is replaced by the classful tree in one step" || fail "legacy upgrade" "$calls"

echo "── the classifier: private never shaped, public always shaped (v4 and v6)"
# Evaluates the filters the script installed the way the kernel does: tcf_proto chains in
# ascending prio, a chain only sees packets of its protocol (802.1Q for a tagged frame, since
# the VLAN device leaves the tag in skb->vlan_tci and skb_protocol() reports it), u32 keys in
# insertion order, first match wins, no match -> priomap[skb->priority = 0].
cat > "$T/classify.py" <<'EOF'
import ipaddress, re, sys
calls = open(sys.argv[1]).read().splitlines()
root = [l for l in calls if " root handle " in l and " prio " in l][-1]
h = re.search(r"root handle (\w+): prio", root).group(1)
bands = int(re.search(r"bands (\d+)", root).group(1))
priomap = [int(x) for x in re.search(r"priomap ((?:\d+ ?)+)", root).group(1).split()]
children = {}
for l in calls:
    m = re.match(r"tc qdisc replace dev \S+ parent (\w+:\w+) handle \w+: (\S+)(.*)", l)
    if m: children[m.group(1)] = (m.group(2), m.group(3).strip())
last_flush = max([i for i, l in enumerate(calls) if l.startswith("tc filter del")] + [-1])
filters = []
for i, l in enumerate(calls[last_flush + 1:]):
    m = re.match(r"tc filter add dev \S+ parent %s: protocol (\S+) prio (\d+) u32 (.*) classid (\S+)$" % h, l)
    if m: filters.append((int(m.group(2)), i, m.group(1), m.group(3), m.group(4)))
filters.sort()
def match(sel, l3, dst):
    if sel == "match u32 0 0": return True
    m = re.match(r"match (ip|ip6) dst (\S+)$", sel)
    if not m: raise SystemExit("unmodelled selector: " + sel)
    fam = "ip" if m.group(1) == "ip" else "ipv6"
    return l3 == fam and ipaddress.ip_address(dst) in ipaddress.ip_network(m.group(2))
for line in sys.stdin:
    tag, l3, dst = line.split()[:3]
    proto = l3 if tag == "-" else tag
    cls = None
    for _, _, p, sel, c in filters:
        if p in (proto, "all") and match(sel, l3, dst):
            cls = c; break
    if cls is None: cls = "%s:%d" % (h, priomap[0] + 1)
    kind, args = children.get(cls, ("pfifo", ""))
    shaped = kind in ("cake", "tbf", "htb") or "bandwidth" in args or "rate" in args
    print(cls, "shaped" if shaped else "unshaped", "%s:%s" % (kind, args))
EOF
probe_lines() {  # "<tag|-> <l3> <dst> <expect> <why>"
cat <<'EOF'
802.1Q ip 172.16.4.2 unshaped pn2832: agent -> CP (prod's CP talks to agents here)
802.1Q ip 172.16.4.10 unshaped pn2832: L2 cache pushes on :8082
802.1Q ip 172.16.0.5 unshaped pn2832: Postgres
802.1Q ipv6 fd00:6249:96d6:377d::2 unshaped pn2832 over IPv6
802.1Q ip 51.159.42.135 unshaped tagged frame to an internet-looking address: the tag alone keeps it unshaped
802.1ad ip 172.16.4.2 unshaped QinQ-tagged frame
- ip 172.16.4.2 unshaped untagged 172.16.0.0/12
- ip 172.31.255.254 unshaped top of 172.16.0.0/12
- ip 10.42.0.7 unshaped untagged 10.0.0.0/8
- ip 192.168.1.1 unshaped untagged 192.168.0.0/16
- ip 100.64.0.1 unshaped CGNAT
- ip 169.254.169.254 unshaped metadata / link-local
- ip 127.0.0.1 unshaped loopback
- ip 224.0.0.251 unshaped multicast
- ipv6 fd00::1 unshaped untagged fd00::/8
- ipv6 fc00::1 unshaped untagged fc00::/7
- ipv6 fe80::1 unshaped link-local (neighbour discovery to a router)
- ipv6 ff02::1:ff00:2 unshaped solicited-node multicast (neighbour discovery)
- ipv6 ::1 unshaped loopback
- arp 51.158.248.1 unshaped ARP (not IP: priomap default)
- ip 51.159.42.135 shaped S3 fr-par over IPv4
- ip 1.1.1.1 shaped internet over IPv4 (also a guest's egress after masquerade)
- ip 51.158.248.1 shaped the on-link public /24 and its gateway
- ip 172.32.0.1 shaped one past 172.16.0.0/12
- ip 172.15.255.255 shaped one before 172.16.0.0/12
- ip 11.0.0.1 shaped one past 10.0.0.0/8
- ip 192.169.0.1 shaped one past 192.168.0.0/16
- ip 100.128.0.1 shaped one past 100.64.0.0/10
- ipv6 2001:bc8:1410::1 shaped S3 nl-ams over IPv6 (where prod's snapshot pushes go)
- ipv6 2606:4700:4700::1111 shaped internet over IPv6 (also a guest's egress after NAT66)
- ipv6 fbff:ffff::1 shaped one before fc00::/7
- ipv6 fe00::1 shaped outside fe80::/10 and ff00::/8
EOF
}
if ! command -v python3 >/dev/null; then
  fail "classifier" "python3 is needed to evaluate the installed filters"
else
  res=$(probe_lines | python3 "$T/classify.py" "$T/shaped.calls" 2>&1) || fail "classifier model" "$res"
  i=0
  while read -r tag l3 dst want why; do
    i=$((i + 1)); got=$(echo "$res" | sed -n "${i}p")
    case "$got" in
      "e5:2 unshaped"*) g=unshaped ;; "e5:1 shaped cake:bandwidth 900mbit"*) g=shaped ;; *) g="?($got)" ;;
    esac
    label="$tag $l3 $dst -> $want ($why)"; [ "$tag" = - ] && label="$l3 $dst -> $want ($why)"
    [ "$g" = "$want" ] && pass "$label" || fail "$label" "got: $got"
  done <<EOF
$(probe_lines)
EOF
fi
priv_last=$(grep -n 'filter add .* classid e5:2$' "$T/shaped.calls" | tail -1 | cut -d: -f1)
pub_first=$(grep -n 'filter add .* classid e5:1$' "$T/shaped.calls" | head -1 | cut -d: -f1)
[ -n "$priv_last" ] && [ -n "$pub_first" ] && [ "$priv_last" -lt "$pub_first" ] \
  && pass "every private rule is in place before the first public rule (a failure part-way under-shapes)" \
  || fail "rule order" "last private at $priv_last, first public at $pub_first"

go_list() { python3 - "$NETMETER" "$1" <<'EOF'
import re, sys
src = open(sys.argv[1]).read()
m = re.search(sys.argv[2] + r"\s*=\s*\[\]string\{(.*?)\}", src, re.S)
print(" ".join(re.findall(r'"([^"]+)"', m.group(1))) if m else "")
EOF
}
for v in 4 6; do
  sh_list=$(sed -n "s/^PRIVATE$v=\"\(.*\)\"$/\1/p" "$SCRIPT")
  go=$(go_list "meterInternal$v")
  [ -n "$go" ] && [ "$sh_list" = "$go" ] && pass "PRIVATE$v matches the host-agent meter's meterInternal$v ($go)" \
    || fail "PRIVATE$v drift" "script: $sh_list / netmeter.go: $go"
done

echo "── off"
run "qdisc mq 0: root" "PT_CAS_COMPRESS=zstd"
[ $rc = 0 ] && [ -z "$calls" ] && pass "unset: the NIC is not touched (default qdisc stays)" || fail "unset untouched" "rc=$rc calls=$calls"

run "$OURS" "PT_PUBLIC_EGRESS_MBIT=0"
[ "$calls" = "tc qdisc del dev eth9 root" ] && pass "0 after shaping: the whole tree is removed (kernel default returns)" \
  || fail "remove tree" "$calls"

run "$OURS" "PT_CAS_COMPRESS=zstd"
[ "$calls" = "tc qdisc del dev eth9 root" ] && echo "$out" | grep -q 'kernel default qdisc restored' \
  && pass "unset after shaping: the tree is removed on the next agent start" || fail "unset removes" "$calls"

run "$LEGACY" ""
[ "$calls" = "tc qdisc del dev eth9 root" ] && pass "unset: #1687's bare cake root is removed too" || fail "remove legacy" "$calls"

run "qdisc fq 8002: root refcnt 2" ""
[ -z "$calls" ] && pass "unset: someone else's root qdisc is left alone" || fail "foreign root" "$calls"
run "qdisc prio 1: root refcnt 2 bands 3 priomap 1 2 2 2 1 2 0 0 1 1 1 1 1 1 1 1" ""
[ -z "$calls" ] && pass "unset: someone else's prio root is left alone" || fail "foreign prio" "$calls"

echo "── refuses nonsense without touching the NIC"
run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=1g"
[ $rc != 0 ] && ! echo "$calls" | grep -q 'qdisc replace' && pass "non-numeric refused" || fail "non-numeric" "rc=$rc $calls"
run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=50"
[ $rc != 0 ] && ! echo "$calls" | grep -q 'qdisc replace' && pass "below 100 Mbit/s refused" || fail "too low" "rc=$rc $calls"

touch "$T/noroute"
run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=900"
rm -f "$T/noroute"
[ $rc = 0 ] && [ -z "$calls" ] && pass "no default route: nothing to shape, agent start not blocked" || fail "no route" "rc=$rc $calls"

echo "── tc fails part-way: back to the kernel default, never half-shaped"
FAIL_AT="cake bandwidth" run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=900"
[ $rc != 0 ] && echo "$calls" | tail -1 | grep -qx 'tc qdisc del dev eth9 root' && ! echo "$calls" | grep -q 'filter add' \
  && echo "$out" | grep -q 'FAILED on eth9 at: cake band' \
  && pass "no sch_cake: the half-built root is removed and the failure is logged" || fail "cake fails" "rc=$rc $calls / $out"
FAIL_AT="ip6 dst fc00::/7" run "qdisc mq 0: root" "PT_PUBLIC_EGRESS_MBIT=900"
[ $rc != 0 ] && ! echo "$calls" | grep -q 'classid e5:1' && echo "$calls" | tail -1 | grep -qx 'tc qdisc del dev eth9 root' \
  && pass "a private rule fails: no public rule was ever added, and the tree is removed" || fail "private rule fails" "rc=$rc $calls"
FAIL_AT="root handle e5: prio" run "qdisc fq 8002: root refcnt 2" "PT_PUBLIC_EGRESS_MBIT=900"
[ $rc != 0 ] && ! echo "$calls" | grep -q 'qdisc del' \
  && pass "the root replace fails: whatever root was there is not deleted" || fail "root fails" "rc=$rc $calls"

echo "── IPv6 on another NIC"
rm -f "$T/calls"; : > "$T/calls"; printf '%s\n' "qdisc mq 0: root" > "$T/root"; echo eth7 > "$T/dev6"
out=$(env FAKE="$T" PT_IP_BIN="$T/bin/ip" PT_TC_BIN="$T/bin/tc" PT_MODPROBE_BIN="$T/bin/modprobe" PT_HOST_ENV_FILE=/dev/null \
      PT_PUBLIC_EGRESS_MBIT=900 bash "$SCRIPT" 2>&1) || true
echo "$out" | grep -q 'IPv6 egress leaves via eth7, not eth9' && pass "says so instead of silently leaving IPv6 unshaped" || fail "v6 dev" "$out"

echo "── wired into every agent start"
pre=$(grep -n '^ExecStartPre=-/opt/platinum/infra/scripts/egress-shape.sh$' "$UNIT" | cut -d: -f1)
start=$(grep -n '^ExecStart=' "$UNIT" | cut -d: -f1)
[ -n "$pre" ] && [ "$pre" -lt "$start" ] && pass "platinum-host-agent.service runs it (failure-tolerant) before the agent" \
  || fail "unit" "ExecStartPre line ${pre:-missing}, ExecStart line $start"

echo "── real kernel: two netns joined by a veth, a VLAN on top, packets counted per band"
if [ "$(uname -s)" != Linux ] || [ "$(id -u)" != 0 ]; then
  echo "  skip (needs root on Linux: sudo bash $0)"
else
  NSA=pt-es-a-$$; NSB=pt-es-b-$$
  a() { ip netns exec "$NSA" "$@"; }; b() { ip netns exec "$NSB" "$@"; }
  setup() {
    ip netns add "$NSA" && ip netns add "$NSB" &&
    ip link add es0 netns "$NSA" type veth peer name es1 netns "$NSB" &&
    a ip link set lo up && b ip link set lo up && a ip link set es0 up && b ip link set es1 up &&
    a ip link add link es0 name es0.v type vlan id 2832 && b ip link add link es1 name es1.v type vlan id 2832 &&
    a ip link set es0.v up && b ip link set es1.v up &&
    a ip addr add 198.51.100.1/24 dev es0 && b ip addr add 198.51.100.2/24 dev es1 &&
    a ip addr add 172.31.9.1/24 dev es0 && b ip addr add 172.31.9.2/24 dev es1 &&
    a ip addr add 172.16.4.3/22 dev es0.v && b ip addr add 172.16.4.2/22 dev es1.v &&
    a ip addr add 203.0.113.1/24 dev es0.v && b ip addr add 203.0.113.2/24 dev es1.v &&
    a ip -6 addr add 2001:db8:1::1/64 dev es0 nodad && b ip -6 addr add 2001:db8:1::2/64 dev es1 nodad &&
    a ip -6 addr add fd00:9::1/64 dev es0 nodad && b ip -6 addr add fd00:9::2/64 dev es1 nodad &&
    a ip -6 addr add fd00:2832::1/64 dev es0.v nodad && b ip -6 addr add fd00:2832::2/64 dev es1.v nodad &&
    a ip route add default via 198.51.100.2 && a ip -6 route add default via 2001:db8:1::2
  }
  sent() { a tc -s qdisc show dev es0 | awk -v h="$1" '$1=="qdisc" {on=($3==h)} on && $1=="Sent" {print $4; exit}'; }
  if ! setup >"$T/ns.err" 2>&1; then
    fail "netns setup" "$(cat "$T/ns.err")"
  elif ! command -v ping >/dev/null 2>&1 || ! a ping -c 1 -W 2 -q 198.51.100.2 >"$T/ping0.err" 2>&1; then
    # CI's job containers are root but have no ping, or cannot pass ICMP across a veth: a
    # check that cannot send a packet before the shaper exists cannot judge the shaper.
    echo "  skip (no packet crosses the veth here before shaping: $(command -v ping >/dev/null 2>&1 && head -c 160 "$T/ping0.err" || echo 'ping not installed'))"
  elif ! a env -u PT_PUBLIC_EGRESS_MBIT PT_PUBLIC_EGRESS_MBIT=500 PT_HOST_ENV_FILE=/dev/null bash "$SCRIPT" >"$T/k.out" 2>&1; then
    fail "script on the real kernel" "$(cat "$T/k.out")"
  else
    pass "installed on a real kernel ($(uname -r), $(tc -V 2>&1 | head -1)): $(cat "$T/k.out")"
    nf=$(a tc filter show dev es0 parent e5: | grep -c 'flowid e5:')
    a env PT_PUBLIC_EGRESS_MBIT=500 PT_HOST_ENV_FILE=/dev/null bash "$SCRIPT" >/dev/null 2>&1
    nf2=$(a tc filter show dev es0 parent e5: | grep -c 'flowid e5:')
    [ "$nf" = 15 ] && [ "$nf2" = 15 ] && pass "15 filters, still 15 after a second run" || fail "filter count" "$nf then $nf2"
    kprobe() {  # dst want why
      u0=$(sent e52:); s0=$(sent e51:)
      a ping -c 20 -i 0.01 -W 1 -q "$1" >/dev/null 2>&1 || { fail "$1 ($3)" "ping failed"; return; }
      du=$(( $(sent e52:) - u0 )); ds=$(( $(sent e51:) - s0 ))
      if [ "$2" = shaped ]; then [ "$ds" -ge 20 ] && pass "$1 -> shaped, cake +$ds pkts ($3)" || fail "$1 ($3)" "cake +$ds, fq_codel +$du"
      else [ "$ds" = 0 ] && [ "$du" -ge 20 ] && pass "$1 -> unshaped, fq_codel +$du pkts, cake +0 ($3)" || fail "$1 ($3)" "cake +$ds, fq_codel +$du"; fi
    }
    kprobe 198.51.100.2 shaped "untagged IPv4 to the internet"
    kprobe 2001:db8:1::2 shaped "untagged IPv6 to the internet"
    kprobe 172.31.9.2 unshaped "untagged IPv4 to 172.16.0.0/12"
    kprobe fd00:9::2 unshaped "untagged IPv6 to fd00::/8"
    kprobe 172.16.4.2 unshaped "IPv4 on the VLAN, like pn2832"
    kprobe fd00:2832::2 unshaped "IPv6 on the VLAN"
    kprobe 203.0.113.2 unshaped "internet-looking address on the VLAN: the tag decides"
    a env PT_PUBLIC_EGRESS_MBIT=0 PT_HOST_ENV_FILE=/dev/null bash "$SCRIPT" >/dev/null 2>&1
    r=$(a tc qdisc show dev es0 root)
    case "$r" in *"prio e5:"*|*cake*) fail "teardown" "$r" ;; *) pass "PT_PUBLIC_EGRESS_MBIT=0: back to the kernel default ($r)" ;; esac
  fi
fi

[ $FAILED = 0 ] && echo "PASS egress-shape" || { echo "FAIL egress-shape"; exit 1; }
