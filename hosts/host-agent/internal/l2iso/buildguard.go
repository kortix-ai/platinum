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
	// BuildGuardPriority runs ahead of the bootstrap output chain (0) and
	// anything at the default output priority, so a DROP here is final no matter
	// what any later output chain would accept — same reasoning as pt_guest_in.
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
)

// BuildGuardIPv4Drops / IPv6Drops are the destination sets a build has no
// legitimate reason to reach. `fib daddr type local` (emitted separately) covers
// every address the host itself holds — loopback, the bridge gateway 10.42.0.1,
// and the host's own public addresses with their service ports — on any host
// without enumerating them, which is what makes this correct on the US, the
// `fast`-pool and the Elastic-Metal hosts whose addressing differs. These sets
// add what is NOT a host-local address: co-resident GUEST IPs and other private
// neighbours (RFC1918 + CGNAT + the guest bridge, which lives in 10.0.0.0/8),
// cloud metadata / link-local, and the IPv6 metadata embeddings.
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
// Order is the mechanism: the DNS allow precedes the drops, and within the
// drops `fib daddr type local` (host's own addresses) precedes the private-range
// drops. The trailing counter (drop in enforce, bare in audit) is what the
// rollout is read from and is the only verdict a non-allowlisted build flow hits.
func BuildGuardRules(g BuildGuard) []string {
	cg := fmt.Sprintf("socket cgroupv2 level 1 %q", g.Slice)
	var rules []string
	add := func(tail string) { rules = append(rules, cg+" "+tail) }
	// verdict is the tail of every drop rule: a named counter plus `drop` in
	// enforce, the counter alone (traffic falls through to accept) in audit. The
	// named counter survives re-applies, like the other guards' counters.
	verdict := "counter name " + CounterBuildEgress
	if g.Mode != ModeAudit {
		verdict += " drop"
	}

	// DNS to the host's stub resolver stays allowed (portability, see const).
	add(fmt.Sprintf("meta l4proto { tcp, udp } th dport 53 ip daddr %s accept", loopbackResolvers))
	// Every address the host itself holds, on any interface: loopback (agent RPC,
	// node_exporter, the resolver stub on non-53 ports), the bridge gateway, and
	// the host's own public addresses with their edge / ssh / direct-TCP ports.
	add("fib daddr type local " + verdict)
	// Cloud metadata / IPv4 link-local.
	add("ip daddr 169.254.0.0/16 " + verdict)
	// Co-resident guests and other private neighbours (the guest bridge is in 10/8).
	add(fmt.Sprintf("ip daddr %s %s", BuildGuardIPv4Drops, verdict))
	// IPv6 loopback / ULA / link-local / metadata embeddings.
	add(fmt.Sprintf("ip6 daddr %s %s", BuildGuardIPv6Drops, verdict))
	return rules
}

// BuildGuardTag is the comment every rule of one generation carries: a hash of
// the rule text. A new agent, a mode switch or a slice-name change changes it, so
// verification fails and the chain is replaced in one transaction.
func BuildGuardTag(rules []string) string {
	sum := sha256.Sum256([]byte(strings.Join(rules, "\n")))
	return buildGuardCommentPrefix + hex.EncodeToString(sum[:4])
}

// BuildGuardRuleset installs pt_build_out as one `nft -f -` script. `add table`,
// `add counter` and `add chain` are idempotent; the flush shares the transaction
// with the re-add, so there is no window in which the chain is half-populated.
func BuildGuardRuleset(g BuildGuard) string {
	var b strings.Builder
	p := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	p("add table inet %s", FilterTable)
	p("add counter inet %s %s", FilterTable, CounterBuildEgress)
	p("add chain inet %s %s { type filter hook output priority %d ; policy accept ; }",
		FilterTable, BuildGuardChain, BuildGuardPriority)
	p("flush chain inet %s %s", FilterTable, BuildGuardChain)
	rules := BuildGuardRules(g)
	tag := BuildGuardTag(rules)
	for _, r := range rules {
		p("add rule inet %s %s %s comment %q", FilterTable, BuildGuardChain, r, tag)
	}
	return b.String()
}

// VerifyBuildGuard reports whether pt_build_out is present and holds exactly the
// generation g produces. In enforce mode it also checks the chain actually drops.
func VerifyBuildGuard(d *Doc, g BuildGuard) error {
	hook, prio, exists, isBase := d.chainSpec(BuildGuardChain)
	if !exists {
		return fmt.Errorf("chain inet %s %s missing", FilterTable, BuildGuardChain)
	}
	if !isBase || hook != "output" || prio != BuildGuardPriority {
		return fmt.Errorf("chain inet %s %s is not a base chain on output priority %d", FilterTable, BuildGuardChain, BuildGuardPriority)
	}
	if g.Mode != ModeAudit && !d.hasDropRule(BuildGuardChain) {
		return fmt.Errorf("chain inet %s %s has no build-egress drop", FilterTable, BuildGuardChain)
	}
	if err := d.verifyTaggedPrefix(BuildGuardChain, buildGuardCommentPrefix, BuildGuardRules(g), BuildGuardTag); err != nil {
		return fmt.Errorf("chain inet %s %s: %w", FilterTable, BuildGuardChain, err)
	}
	if n := d.RuleCount(BuildGuardChain); n != len(BuildGuardRules(g)) {
		return fmt.Errorf("chain inet %s %s holds %d rules, want %d (an untagged rule was added)", FilterTable, BuildGuardChain, n, len(BuildGuardRules(g)))
	}
	return nil
}

// BuildGuardChainNeedsRebuild reports whether pt_build_out exists with the wrong
// spec, which `add chain` would refuse to correct.
func BuildGuardChainNeedsRebuild(d *Doc) bool {
	hook, prio, exists, isBase := d.chainSpec(BuildGuardChain)
	return exists && (!isBase || hook != "output" || prio != BuildGuardPriority)
}

// BuildGuardDocument renders the chain as a standalone nft script so CI can feed
// it to `nft --check -f -` (testdata/buildguard.nft).
func BuildGuardDocument(g BuildGuard) string { return BuildGuardRuleset(g) }
