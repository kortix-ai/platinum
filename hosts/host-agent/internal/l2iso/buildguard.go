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
// handshake. Builds share the slice, so one build can reach another concurrent
// build's listener, as it could before this guard existed.
//
// Pure, like netguard and the rest of this package: it only builds and verifies
// rule text. The nft glue lives in cmd/host-agent/buildguard.go.

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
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

	// BuildSlice is the systemd slice every build subprocess tree runs under
	// (buildio.go). `socket cgroupv2 level 1` matches a socket whose level-1
	// cgroup ancestor is this slice, i.e. any podman/buildah/RUN process of a
	// build, and nothing else on the host (the agent is in its own service
	// cgroup, CH is in pt-vms.slice).
	BuildSlice = "pt-builds.slice"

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
)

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

// BuildGuard is what the chain is built from.
type BuildGuard struct {
	// Mode: ModeEnforce drops, ModeAudit only counts.
	Mode Mode
	// Slice is the cgroup the `socket cgroupv2 level 1` match is keyed to;
	// BuildSlice in production, overridden in tests.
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
	cg := fmt.Sprintf("socket cgroupv2 level 1 %q", g.Slice)
	var rules []string
	add := func(tail string) { rules = append(rules, cg+" "+tail) }
	verdict := buildGuardVerdict(g)

	// DNS to the host's stub resolver stays allowed (portability, see const).
	add(fmt.Sprintf("meta l4proto { tcp, udp } th dport 53 ip daddr %s accept", loopbackResolvers))
	// Every address the host itself holds, on any interface: loopback (agent RPC,
	// node_exporter, the resolver stub on non-53 ports, the build's own servers),
	// the bridge gateway, and the host's own public addresses with their edge /
	// ssh / direct-TCP ports. A new connection is marked for pt_build_in, which
	// drops it unless a build socket receives it. The rest of the flow (a reply
	// to a host-initiated connection, too) is accepted here, so a local address
	// inside 10/8 or 172.16/12 never meets the private-range drops below.
	add("fib daddr type local ct state new ct mark set ct mark | " + buildLocalMark + " accept")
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
		// A build's new connection whose receiving socket is in the build slice.
		fmt.Sprintf("%s ct state new socket cgroupv2 level 1 %q ct mark set ct mark | %s accept",
			has(buildLocalMark), g.Slice, buildPeerMark),
		// Any other host-local destination is a host service.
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
// chains: a hash of their rule text. A new agent, a mode switch or a slice-name
// change changes it, so verification fails and both chains are replaced in one
// transaction.
func BuildGuardTag(g BuildGuard) string {
	h := sha256.New()
	for _, c := range buildGuardChains(g) {
		for _, r := range c.rules {
			fmt.Fprintf(h, "%s %s\n", c.name, r)
		}
	}
	return buildGuardCommentPrefix + hex.EncodeToString(h.Sum(nil)[:4])
}

// BuildGuardRuleset installs both chains as one `nft -f -` script. `add table`,
// `add counter` and `add chain` are idempotent; each flush shares the
// transaction with the re-add, so there is no window in which a chain is
// half-populated or one half runs without the other.
func BuildGuardRuleset(g BuildGuard) string {
	var b strings.Builder
	p := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	p("add table inet %s", FilterTable)
	p("add counter inet %s %s", FilterTable, CounterBuildEgress)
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

// VerifyBuildGuard reports whether both chains are present and hold exactly the
// generation g produces. In enforce mode it also checks each chain actually drops.
func VerifyBuildGuard(d *Doc, g BuildGuard) error {
	tag := BuildGuardTag(g)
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
