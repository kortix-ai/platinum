package l2iso

// Template-build egress isolation (H4, security review 2026-10-22).
//
// Template builds run `podman build --network=host` (commit 109a0c247, to dodge
// the netavark 1.4.0 per-build-bridge "Chain already exists" race that stuck a
// transient glitch as a cached build_failed template). Host netns means a build
// RUN step — arbitrary, attacker-authored, running as root inside the container
// but in the HOST network namespace — sees everything the host sees: the cloud
// metadata endpoint (169.254.169.254 / 169.254.42.42), node_exporter :9100, the
// agent's own RPC :18048, a private Postgres / the control plane, the egress
// proxy and cell-S3 gateway on the bridge, and every co-resident tenant's guest
// IP. Every other isolation layer (netguard guard, l2iso pt_xtenant, pt_guest_in)
// is keyed to the forward/bridge/input hooks and to iifname "pt-*", so none of
// them sees traffic a build ORIGINATES from the host. Reproduced on a Dev host
// 2026-10-22: a `--network=host` build reached 127.0.0.1:18048, 10.42.0.1:18050,
// the host's public :18048/:22, and a co-resident guest's :22.
//
// Keeping host netns (so the netavark race stays dodged) and fixing the leak on
// the OUTPUT path: builds already run inside a systemd slice
// (buildio.go lowPrioBuildCommand → --slice=pt-builds.slice, every build socket
// is therefore in a cgroup under pt-builds.slice), so an output base chain can
// match build-originated packets with `socket cgroupv2` and drop the ones bound
// for anything internal, while public egress (apt/npm/pip/git, registry pulls)
// and DNS keep working. Proven on a Dev host: with the chain live a build still
// did `RUN curl https://example.com` and resolved names, but every internal
// target above failed.
//
// The slice's cgroup is pt.slice/pt-builds.slice: systemd reads a dash in a
// slice name as nesting. The first generations matched `level 1
// "pt-builds.slice"`, a top-level cgroup only podman's cgroupfs
// --cgroup-parent leaves were ever made in, so only RUN steps were filtered:
// the wrapper's package-install chroot, `git clone` and `podman pull` ran in
// the systemd slice and reached 127.0.0.1:18048 and :9100 (Dev, 2026-10-29),
// and RUN steps ran outside the slice's CPUQuota, CPUWeight and IOWeight.
// Every build process now runs under the systemd slice (podman's leaves are
// made inside it, buildio.go podmanCgroupParentArgs), and the match is
// BuildSlice at its own depth.
//
// A build may still reach its OWN listeners on a host-local address. Host netns
// puts a RUN step's 127.0.0.1 server on the host's loopback, so the first
// version (drop every `fib daddr type local` packet on output) also cut a build
// off from itself: Kortix's `kortix-opencode-warmup` starts `opencode serve` on
// 127.0.0.1:<port> and polls it, every poll was dropped, and its builds failed
// 6-26 times a day instead of 2 (prod, from 2026-10-22). Who may be reached is
// only known on the receiving side, so the decision moves there: pt_build_out
// marks a build's NEW connection to a host-local address (buildLocalMark) and
// lets it through; pt_build_in, on input, admits it only if the socket that
// receives that first packet is in the build slice too (buildPeerMark), and
// drops it otherwise. The verdict is taken once, at the SYN, and carried in the
// conntrack mark: the handshake's final ACK lands on a request socket, which
// `socket cgroupv2` cannot match, so a per-packet receiver check breaks every
// handshake.
//
// "In the build slice" is not enough: concurrent builds share the slice, so one
// build could reach another's listener, e.g. squat the port a second build's
// warm-up polls and answer it. Each process tree of a build has a cgroup one
// level below the slice that no other build shares: a RUN step's container is
// in podman's --cgroup-parent leaf pt.slice/pt-builds.slice/b-<id>-<n> (a
// rootless build's in .../r-<n>), the template wrapper and its chroot steps,
// `git clone` and the rest in their own systemd-run scope. A server and the
// client that polls it run in the same tree, so pt_build_in also requires the
// receiving socket's cgroup at that level to be the sender's. nft cannot
// compare two runtime values, and the ct mark is too small for a 64-bit cgroup
// id, so the sender's identity rides in a dynamic set (BuildGuardPeerSet):
// pt_build_out adds `ct id . hash(sender's cgroup)` with the mark, and
// pt_build_in admits only if `ct id . hash(receiver's cgroup)` is in it, then
// deletes the element. The kernel computes both ids when the connection
// opens, so the agent keeps no per-build state and nothing has to follow crun
// as it creates and removes a build's leaf.
//
// Pure, like netguard and the rest of this package: it only builds and verifies
// rule text. The nft glue lives in cmd/host-agent/buildguard.go.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/netip"
	"strings"
)

const (
	// BuildGuardChain is a base chain on the OUTPUT hook in inet platinum_filter,
	// next to the guard / pt_xtenant / pt_guest_in. The bootstrap "output" chain
	// name is taken, like "input" is for pt_guest_in.
	BuildGuardChain = "pt_build_out"
	// BuildGuardInChain is its INPUT half: the base chain that decides a build's
	// connection to a host-local address by the socket receiving it. It sits next
	// to pt_guest_in; the two never match the same packet (pt-* vs. marked).
	BuildGuardInChain = "pt_build_in"
	// BuildGuardPriority runs ahead of the bootstrap output chain (0) and
	// anything at the default output priority, so a DROP here is final no matter
	// what any later output chain would accept — same reasoning as pt_guest_in.
	// Both chains use it.
	BuildGuardPriority = -10
	// CounterBuildEgress counts build-originated packets that matched nothing on
	// the allowlist: in enforce the drops, in audit what WOULD have been dropped.
	CounterBuildEgress = "c_build_egr"

	buildGuardCommentPrefix = "pt-bge "

	// BuildSlice is the cgroup of the systemd slice pt-builds.slice, relative to
	// the cgroup2 root, that every build process runs under (buildio.go):
	// systemd nests a dashed slice name, so it is pt.slice/pt-builds.slice.
	// `socket cgroupv2 level 2` matches a socket whose level-2 ancestor is it,
	// i.e. any podman/buildah/RUN/wrapper/git process of a build, and nothing
	// else on the host (the agent is in its own service cgroup, CH is in
	// pt.slice/pt-vms.slice).
	BuildSlice = "pt.slice/pt-builds.slice"

	// Loopback resolver addresses. A build whose /etc/resolv.conf points at the
	// systemd-resolved stub (127.0.0.53, or 127.0.0.54 for the delegated
	// resolver) must still resolve names; everything else to loopback is a host
	// service and is dropped. Hosts that resolve via a routable nameserver don't
	// hit this rule (0 packets) — it is there for portability across the fleet.
	loopbackResolvers = "{ 127.0.0.53, 127.0.0.54 }"

	// Conntrack mark bits, unused by every other Platinum ruleset (Tailscale owns
	// 0x00ff0000). buildLocalMark: a build opened this connection to a host-local
	// address. buildPeerMark: its first packet reached a socket in the build slice.
	buildLocalMark = "0x10000000"
	buildPeerMark  = "0x20000000"

	// BuildGuardPeerSet carries a new host-local connection's sender from
	// pt_build_out to pt_build_in: `ct id . hash(sender's build cgroup id)`, the
	// cgroup one level below the slice (BuildGuard.peerKey).
	// An element lives from the SYN leaving to the same SYN arriving (loopback,
	// microseconds); pt_build_in deletes it on admit, so only refused attempts
	// wait out the timeout. When the set is full the add fails AFTER the mark
	// is set, so the connection is refused, never let through.
	BuildGuardPeerSet = "pt_build_peer"
	// buildPeerSetSpec: the key is 32-bit ct id . 32-bit hash. `typeof ct id .
	// ct mark` only borrows ct mark's 32-bit type for the hash: nft 1.0.9 accepts
	// `typeof ct id . jhash ...` but then segfaults listing the set. A hash, not
	// the raw cgroup id: nft prints a cgroupsv2 element by walking /sys/fs/cgroup
	// for its path, about 1 ms per element, and every `nft -j list table inet
	// platinum_filter` the agent runs would pay that for each live element (2.8 s
	// for 3,000 on a Dev host; 0.11 s for 11,000 hashed). `add set` updates an
	// existing set's size and timeout in place but refuses a different key, so a
	// key change needs a new set name.
	buildPeerSetSpec = "typeof ct id . ct mark ; size 65536 ; flags dynamic,timeout ; timeout 5s ;"
	// What VerifyBuildGuard expects `nft -j` to report for that spec.
	buildPeerSetSize     = 65536
	buildPeerSetTimeoutS = 5
)

// sliceLevel is the depth of g.Slice below the cgroup2 root, the level a
// `socket cgroupv2 level N` match on it names: 2 for pt.slice/pt-builds.slice.
func (g BuildGuard) sliceLevel() int {
	return strings.Count(strings.Trim(g.Slice, "/"), "/") + 1
}

// peerKey is computed the same way on both hooks: on output the socket is the
// sender's, on input the one the SYN is delivered to, each hashed at the level
// just below the slice, a build process tree's own cgroup. The explicit seed is
// what makes the two rules agree: without one the kernel draws a random seed
// per rule. Two different build cgroups collide with probability 2^-32, and the
// slice check stays, so a collision could at worst pair two builds, never a
// build and a host service.
func (g BuildGuard) peerKey() string {
	return fmt.Sprintf("ct id . jhash socket cgroupv2 level %d mod 4294967295 seed 0x70746267", g.sliceLevel()+1)
}

// sliceMatch is the `socket cgroupv2` expression every rule of both chains is
// gated on.
func (g BuildGuard) sliceMatch() string {
	return fmt.Sprintf("socket cgroupv2 level %d %q", g.sliceLevel(), g.Slice)
}

// BuildGuardIPv4Drops / IPv6Drops are the destination sets a build has no
// legitimate reason to reach. `fib daddr type local` (emitted separately, and
// decided on input) covers every address the host itself holds — loopback, the
// bridge gateway 10.42.0.1, and the host's own public addresses with their
// service ports — on any host without enumerating them, which is what makes this
// correct on the US, the `fast`-pool and the Elastic-Metal hosts whose
// addressing differs. These sets add what is NOT a host-local address:
// co-resident GUEST IPs and other private neighbours (RFC1918 + CGNAT + the
// guest bridge, which lives in 10.0.0.0/8), cloud metadata / link-local, and the
// IPv6 metadata embeddings.
const (
	BuildGuardIPv4Drops = "{ 10.0.0.0/8, 100.64.0.0/10, 172.16.0.0/12, 192.168.0.0/16 }"
	// IPv6: ::1 loopback, unique-local fc00::/7 (the guest segment fd11:17ec:184c::/64
	// and the tailnet), link-local fe80::/10, plus AWS IMDSv6 and the NAT64 /
	// 6to4 embeddings of 169.254.169.254 (same set netguard.AlwaysOn blackholes).
	BuildGuardIPv6Drops = "{ ::1, fc00::/7, fe80::/10, fd00:ec2::/64, 64:ff9b::/96, 2002:a9fe::/32 }"
)

// BuildCannotReach says whether the chain drops what a build sends to a: an address in
// the sets above, or one that is only ever this machine or this link.
func BuildCannotReach(a netip.Addr) bool {
	a = a.Unmap()
	if a.IsLoopback() || a.IsLinkLocalUnicast() || a.IsUnspecified() {
		return true
	}
	for _, p := range strings.Split(strings.NewReplacer("{ ", "", " }", "").Replace(BuildGuardIPv4Drops+", "+BuildGuardIPv6Drops), ", ") {
		if net, err := netip.ParsePrefix(p); err == nil && net.Contains(a) {
			return true
		}
	}
	return false
}

// BuildGuard is what the chain is built from.
type BuildGuard struct {
	// Mode: ModeEnforce drops, ModeAudit only counts.
	Mode Mode
	// Slice is the cgroup path the `socket cgroupv2` match is keyed to, at its
	// own depth; BuildSlice in production, overridden in tests.
	Slice string
}

// ParseBuildGuardMode maps PT_BUILD_EGRESS onto a Mode. UNSET is ENFORCE: a
// build is untrusted and the allowlist covers every flow a legitimate build
// needs (public egress + DNS). Audit is the break-glass if a real build is ever
// found to need an internal destination; an unrecognised value is enforce with
// ok=false so the caller warns.
func ParseBuildGuardMode(s string) (Mode, bool) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", string(ModeEnforce):
		return ModeEnforce, true
	case string(ModeAudit):
		return ModeAudit, true
	default:
		return ModeEnforce, false
	}
}

// BuildGuardRules returns the rules of pt_build_out, i.e. everything after
// `add rule inet platinum_filter pt_build_out`, WITHOUT their comment. Every
// rule is gated on the build cgroup so nothing the host-agent, CH or any other
// process originates is ever touched; a non-build socket matches no rule and
// falls through to the chain's accept policy.
//
// Order is the mechanism: the DNS allow precedes the rest, and `fib daddr type
// local` (host's own addresses, handed to pt_build_in) precedes the
// private-range drops. The trailing counter (drop in enforce, bare in audit) is
// what the rollout is read from and is the only verdict a non-allowlisted build
// flow hits.
func BuildGuardRules(g BuildGuard) []string {
	cg := g.sliceMatch()
	var rules []string
	add := func(tail string) { rules = append(rules, cg+" "+tail) }
	verdict := buildGuardVerdict(g)

	// DNS to the host's stub resolver stays allowed (portability, see const).
	add(fmt.Sprintf("meta l4proto { tcp, udp } th dport 53 ip daddr %s accept", loopbackResolvers))
	// Every address the host itself holds, on any interface: loopback (agent RPC,
	// node_exporter, the resolver stub on non-53 ports, the build's own servers),
	// the bridge gateway, and the host's own public addresses with their edge /
	// ssh / direct-TCP ports. A new connection is marked for pt_build_in, and its
	// sender recorded in the peer set; pt_build_in drops it unless a socket of
	// the same build receives it. The rest of the flow (a reply to a
	// host-initiated connection, too) is accepted here, so a local address inside
	// 10/8 or 172.16/12 never meets the private-range drops below.
	add(fmt.Sprintf("fib daddr type local ct state new ct mark set ct mark | %s add @%s { %s } accept",
		buildLocalMark, BuildGuardPeerSet, g.peerKey()))
	add("fib daddr type local accept")
	// Cloud metadata / IPv4 link-local.
	add("ip daddr 169.254.0.0/16 " + verdict)
	// Co-resident guests and other private neighbours (the guest bridge is in 10/8).
	add(fmt.Sprintf("ip daddr %s %s", BuildGuardIPv4Drops, verdict))
	// IPv6 loopback / ULA / link-local / metadata embeddings.
	add(fmt.Sprintf("ip6 daddr %s %s", BuildGuardIPv6Drops, verdict))
	return rules
}

// BuildGuardInRules returns the rules of pt_build_in. They are NOT gated on the
// build cgroup, which on input would be the receiver's: each one needs a mark
// that only a build-originated packet gets (BuildGuardRules), so any other
// connection matches nothing and falls through to the accept policy.
func BuildGuardInRules(g BuildGuard) []string {
	has := func(bit string) string { return "ct mark & " + bit + " == " + bit }
	return []string{
		// Admitted at its first packet: the rest is the build talking to itself.
		has(buildPeerMark) + " accept",
		// A build's new connection whose receiving socket is in the build slice
		// AND in the sender's own build cgroup: the peer-set lookup only hits
		// when both ends hash alike. The mark is set before the element is
		// deleted: if the delete ever failed, this SYN would fall to the drop
		// below but its retransmit would be admitted by the rule above.
		fmt.Sprintf("%s ct state new %s %s @%s ct mark set ct mark | %s delete @%s { %s } accept",
			has(buildLocalMark), g.sliceMatch(), g.peerKey(), BuildGuardPeerSet, buildPeerMark, BuildGuardPeerSet, g.peerKey()),
		// Any other host-local destination is a host service or another build.
		has(buildLocalMark) + " " + buildGuardVerdict(g),
	}
}

// buildGuardVerdict is the tail of every drop rule: a named counter plus `drop`
// in enforce, the counter alone (traffic falls through to accept) in audit. The
// named counter survives re-applies, like the other guards' counters.
func buildGuardVerdict(g BuildGuard) string {
	if g.Mode == ModeAudit {
		return "counter name " + CounterBuildEgress
	}
	return "counter name " + CounterBuildEgress + " drop"
}

type buildGuardChain struct {
	name, hook string
	rules      []string
}

// buildGuardChains is one generation, in install order: the output half that
// marks, then the input half that reads the mark.
func buildGuardChains(g BuildGuard) []buildGuardChain {
	return []buildGuardChain{
		{BuildGuardChain, "output", BuildGuardRules(g)},
		{BuildGuardInChain, "input", BuildGuardInRules(g)},
	}
}

// BuildGuardTag is the comment every rule of one generation carries, in both
// chains: a hash of their rule text and the peer set's spec. A new agent, a mode
// switch or a slice-name change changes it, so verification fails and both
// chains are replaced in one transaction.
func BuildGuardTag(g BuildGuard) string {
	h := sha256.New()
	fmt.Fprintf(h, "set %s %s\n", BuildGuardPeerSet, buildPeerSetSpec)
	for _, c := range buildGuardChains(g) {
		for _, r := range c.rules {
			fmt.Fprintf(h, "%s %s\n", c.name, r)
		}
	}
	return buildGuardCommentPrefix + hex.EncodeToString(h.Sum(nil)[:4])
}

// BuildGuardRuleset installs the peer set and both chains as one `nft -f -`
// script. `add table`, `add counter`, `add set` and `add chain` are idempotent;
// each flush shares the transaction with the re-add, so there is no window in
// which a chain is half-populated or one half runs without the other. The set
// comes first because both chains' rules name it.
func BuildGuardRuleset(g BuildGuard) string {
	var b strings.Builder
	p := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	p("add table inet %s", FilterTable)
	p("add counter inet %s %s", FilterTable, CounterBuildEgress)
	p("add set inet %s %s { %s }", FilterTable, BuildGuardPeerSet, buildPeerSetSpec)
	tag := BuildGuardTag(g)
	for _, c := range buildGuardChains(g) {
		p("add chain inet %s %s { type filter hook %s priority %d ; policy accept ; }",
			FilterTable, c.name, c.hook, BuildGuardPriority)
		p("flush chain inet %s %s", FilterTable, c.name)
		for _, r := range c.rules {
			p("add rule inet %s %s %s comment %q", FilterTable, c.name, r, tag)
		}
	}
	return b.String()
}

// buildPeerSetKeyType is how `nft -j` reports the peer set's key: ct id is a
// plain integer, the hash takes ct mark's type.
var buildPeerSetKeyType = []string{"integer", "mark"}

// VerifyBuildGuard reports whether the peer set and both chains are present and
// the chains hold exactly the generation g produces. In enforce mode it also
// checks each chain actually drops.
func VerifyBuildGuard(d *Doc, g BuildGuard) error {
	tag := BuildGuardTag(g)
	if err := verifyBuildPeerSet(d); err != nil {
		return err
	}
	for _, c := range buildGuardChains(g) {
		hook, prio, exists, isBase := d.chainSpec(c.name)
		if !exists {
			return fmt.Errorf("chain inet %s %s missing", FilterTable, c.name)
		}
		if !isBase || hook != c.hook || prio != BuildGuardPriority {
			return fmt.Errorf("chain inet %s %s is not a base chain on %s priority %d", FilterTable, c.name, c.hook, BuildGuardPriority)
		}
		if g.Mode != ModeAudit && !d.hasDropRule(c.name) {
			return fmt.Errorf("chain inet %s %s has no build-egress drop", FilterTable, c.name)
		}
		if err := d.verifyTaggedPrefix(c.name, buildGuardCommentPrefix, c.rules, func([]string) string { return tag }); err != nil {
			return fmt.Errorf("chain inet %s %s: %w", FilterTable, c.name, err)
		}
		if n := d.RuleCount(c.name); n != len(c.rules) {
			return fmt.Errorf("chain inet %s %s holds %d rules, want %d (an untagged rule was added)", FilterTable, c.name, n, len(c.rules))
		}
	}
	return nil
}

// verifyBuildPeerSet checks the peer set's key, size, timeout and flags. A
// drifted size or timeout fails verification and the re-apply's `add set`
// corrects it in place.
func verifyBuildPeerSet(d *Doc) error {
	s := d.set(BuildGuardPeerSet)
	if s == nil {
		return fmt.Errorf("set inet %s %s missing", FilterTable, BuildGuardPeerSet)
	}
	key, _ := d.setKeyType(BuildGuardPeerSet)
	if strings.Join(key, " . ") != strings.Join(buildPeerSetKeyType, " . ") {
		return fmt.Errorf("set inet %s %s has key %v, want %v", FilterTable, BuildGuardPeerSet, key, buildPeerSetKeyType)
	}
	var size, timeout int
	_ = json.Unmarshal(s.Size, &size)
	_ = json.Unmarshal(s.Timeout, &timeout)
	var flags []string
	if json.Unmarshal(s.Flags, &flags) != nil {
		var one string
		if json.Unmarshal(s.Flags, &one) == nil {
			flags = []string{one}
		}
	}
	has := map[string]bool{}
	for _, f := range flags {
		has[f] = true
	}
	if size != buildPeerSetSize || timeout != buildPeerSetTimeoutS || !has["dynamic"] || !has["timeout"] {
		return fmt.Errorf("set inet %s %s is size %s timeout %s flags %s, want size %d timeout %d flags dynamic,timeout",
			FilterTable, BuildGuardPeerSet, s.Size, s.Timeout, s.Flags, buildPeerSetSize, buildPeerSetTimeoutS)
	}
	return nil
}

// BuildGuardChainsNeedingRebuild returns the build-guard chains that exist with
// the wrong spec, which `add chain` would refuse to correct.
func BuildGuardChainsNeedingRebuild(d *Doc) []string {
	var out []string
	for _, c := range buildGuardChains(BuildGuard{}) { // name and hook only
		hook, prio, exists, isBase := d.chainSpec(c.name)
		if exists && (!isBase || hook != c.hook || prio != BuildGuardPriority) {
			out = append(out, c.name)
		}
	}
	return out
}

// BuildGuardDocument renders both chains as a standalone nft script so CI can feed
// it to `nft --check -f -` (testdata/buildguard.nft).
func BuildGuardDocument(g BuildGuard) string { return BuildGuardRuleset(g) }
