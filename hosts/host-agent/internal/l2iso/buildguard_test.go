package l2iso

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// prodBuildGuard is the config a real host passes (cmd/host-agent buildguard.go):
// the enforcement mode and the build slice the cgroup match is keyed to.
func prodBuildGuard(mode Mode) BuildGuard {
	return BuildGuard{Mode: mode, Slice: BuildSlice}
}

// Golden fixture. CI (quality.yml nft-syntax) creates /sys/fs/cgroup/pt.slice/pt-builds.slice
// then feeds this to `nft --check -f` on a Linux runner — the only automated
// proof the kernel accepts the text. `socket cgroupv2` needs the cgroup path to
// resolve, which is why the CI step makes the slice first.
func TestBuildGuardDocumentMatchesFixture(t *testing.T) {
	got := BuildGuardDocument(prodBuildGuard(ModeEnforce))
	path := filepath.Join("testdata", "buildguard.nft")
	if *updateFixture {
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		t.Fatalf("testdata/buildguard.nft is stale; regenerate with -update\n--- got ---\n%s\n--- want ---\n%s", got, want)
	}
}

// The whole rule set, in order. Every line is a decision about what a build may
// reach; adding or reordering one has to change this test on purpose.
func TestBuildGuardRulesAreExactlyTheAllowlist(t *testing.T) {
	cg := `socket cgroupv2 level 2 "pt.slice/pt-builds.slice"`
	key := "ct id . jhash socket cgroupv2 level 3 mod 4294967295 seed 0x70746267"
	g := prodBuildGuard(ModeEnforce)
	for _, c := range []struct {
		chain     string
		got, want []string
	}{
		{BuildGuardChain, BuildGuardRules(g), []string{
			cg + " meta l4proto { tcp, udp } th dport 53 ip daddr { 127.0.0.53, 127.0.0.54 } accept",
			cg + " fib daddr type local ct state new ct mark set ct mark | 0x10000000 add @pt_build_peer { " + key + " } accept",
			cg + " fib daddr type local accept",
			cg + " ip daddr 169.254.0.0/16 counter name c_build_egr drop",
			cg + " ip daddr { 10.0.0.0/8, 100.64.0.0/10, 172.16.0.0/12, 192.168.0.0/16 } counter name c_build_egr drop",
			cg + " ip6 daddr { ::1, fc00::/7, fe80::/10, fd00:ec2::/64, 64:ff9b::/96, 2002:a9fe::/32 } counter name c_build_egr drop",
		}},
		{BuildGuardInChain, BuildGuardInRules(g), []string{
			"ct mark & 0x20000000 == 0x20000000 accept",
			"ct mark & 0x10000000 == 0x10000000 ct state new " + cg + " " + key + " @pt_build_peer ct mark set ct mark | 0x20000000 delete @pt_build_peer { " + key + " } accept",
			"ct mark & 0x10000000 == 0x10000000 counter name c_build_egr drop",
		}},
	} {
		if len(c.got) != len(c.want) {
			t.Fatalf("%s: rule count %d, want %d:\n%s", c.chain, len(c.got), len(c.want), strings.Join(c.got, "\n"))
		}
		for i := range c.want {
			if c.got[i] != c.want[i] {
				t.Errorf("%s rule %d:\n got: %s\nwant: %s", c.chain, i, c.got[i], c.want[i])
			}
		}
	}
}

// Every OUTPUT rule is gated on the build cgroup: a non-build socket (the agent,
// CH, sshd, a sandbox's own egress) matches nothing and falls through to accept,
// so the chain can only ever touch build-originated traffic. This is the whole
// reason it is safe to put a drop on the shared OUTPUT hook.
func TestBuildGuardEveryRuleIsGatedOnTheBuildCgroup(t *testing.T) {
	for _, m := range []Mode{ModeEnforce, ModeAudit} {
		for _, r := range BuildGuardRules(prodBuildGuard(m)) {
			if !strings.HasPrefix(r, `socket cgroupv2 level 2 "pt.slice/pt-builds.slice" `) {
				t.Fatalf("mode %s: a rule is not scoped to the build cgroup: %q", m, r)
			}
		}
	}
}

// Public egress and DNS are NOT in the rule set: a build reaching a public IP on
// any port, or the host stub resolver on 53, falls through to the chain's accept
// policy. The only accepts are the DNS carve-out and the host-local hand-off to
// pt_build_in; everything else explicit drops.
func TestBuildGuardAllowsPublicEgressAndDNSByFallthrough(t *testing.T) {
	rules := BuildGuardRules(prodBuildGuard(ModeEnforce))
	var dns, local int
	for _, r := range rules {
		if !strings.HasSuffix(r, " accept") {
			continue
		}
		switch {
		case strings.Contains(r, "dport 53"):
			dns++
		case strings.Contains(r, " fib daddr type local "):
			local++
		default:
			t.Errorf("an accept that is neither the DNS carve-out nor the host-local hand-off: %s", r)
		}
	}
	if dns != 1 || local != 2 {
		t.Fatalf("want one DNS accept and two host-local accepts, got %d and %d", dns, local)
	}
	// No rule names a public destination: public egress is the fallthrough.
	for _, r := range rules {
		if strings.Contains(r, "0.0.0.0/0") || strings.Contains(r, "::/0") {
			t.Errorf("a rule matches all addresses — public egress must be fallthrough, not a rule: %s", r)
		}
	}
}

// A build's connection to a host-local address leaves output only marked, and
// pt_build_in admits it only when the socket receiving its first packet is in
// the build slice: the build's own 127.0.0.1 server (the opencode warm-up),
// never the agent, node_exporter, the edge or sshd. Every input rule needs the
// mark, so traffic no build sent (the host's own loopback, a guest, the
// internet) matches nothing there.
func TestBuildGuardInputAdmitsOnlyBuildSliceReceivers(t *testing.T) {
	for _, m := range []Mode{ModeEnforce, ModeAudit} {
		g := prodBuildGuard(m)
		marking := 0
		for _, r := range BuildGuardRules(g) {
			if strings.Contains(r, "ct mark set") {
				marking++
				if !strings.Contains(r, " fib daddr type local ct state new ct mark set ct mark | "+buildLocalMark+" ") || !strings.HasSuffix(r, " accept") {
					t.Errorf("mode %s: output may mark only a build's new host-local connection: %s", m, r)
				}
			}
		}
		if marking != 1 {
			t.Fatalf("mode %s: want one marking output rule, got %d", m, marking)
		}

		in := BuildGuardInRules(g)
		admits := 0
		for i, r := range in {
			if !strings.HasPrefix(r, "ct mark & ") {
				t.Fatalf("mode %s: input rule %d is not gated on a build mark: %s", m, i, r)
			}
			if strings.Contains(r, "| "+buildPeerMark) {
				admits++
				if !strings.Contains(r, `ct state new socket cgroupv2 level 2 "pt.slice/pt-builds.slice" `) {
					t.Errorf("mode %s: the admit must require a new connection received in the build slice: %s", m, r)
				}
			}
		}
		if admits != 1 {
			t.Fatalf("mode %s: want one admitting input rule, got %d", m, admits)
		}
		// The catch-all comes last: every marked connection not admitted above.
		last := in[len(in)-1]
		if want := "ct mark & " + buildLocalMark + " == " + buildLocalMark + " counter name c_build_egr"; !strings.HasPrefix(last, want) {
			t.Fatalf("mode %s: last input rule %q, want the counted catch-all %q", m, last, want)
		}
		if drops := strings.HasSuffix(last, " drop"); drops != (m == ModeEnforce) {
			t.Fatalf("mode %s: catch-all drops=%v", m, drops)
		}
	}
}

// Concurrent builds share pt-builds.slice, so "the receiver is in the slice"
// let one build reach another's listener (squat the port its warm-up polls).
// The pairing: output records `ct id . hash(sender's build cgroup)` in the
// SAME rule that marks the connection, and the input admit requires the
// receiver's build cgroup to produce the SAME key. Both sides must use one
// key expression (a different level, seed or hash and nothing would ever
// pair), the lookup must gate the mark, and the mark must precede the delete.
func TestBuildGuardPairsTheReceiverWithTheSendersBuild(t *testing.T) {
	for _, m := range []Mode{ModeEnforce, ModeAudit} {
		g := prodBuildGuard(m)
		buildPeerKey := g.peerKey()
		if !strings.Contains(buildPeerKey, "socket cgroupv2 level 3 ") || !strings.Contains(buildPeerKey, " seed 0x") || !strings.HasPrefix(buildPeerKey, "ct id . ") {
			t.Fatalf("the key must be the connection's ct id and a seeded hash of the cgroup one level below the slice: %s", buildPeerKey)
		}
		set := "@" + BuildGuardPeerSet
		records := 0
		for _, r := range BuildGuardRules(g) {
			if !strings.Contains(r, set) {
				continue
			}
			records++
			mark, add := strings.Index(r, "ct mark set ct mark | "+buildLocalMark), strings.Index(r, "add "+set+" { "+buildPeerKey+" }")
			if mark < 0 || add < mark {
				// Marked first: a failed add (full set) must leave a marked,
				// unrecorded connection, which pt_build_in refuses.
				t.Errorf("mode %s: output must mark, then record the sender: %s", m, r)
			}
		}
		if records != 1 {
			t.Fatalf("mode %s: want one output rule recording the sender, got %d", m, records)
		}

		admits := 0
		for _, r := range BuildGuardInRules(g) {
			if !strings.Contains(r, "| "+buildPeerMark) {
				if strings.Contains(r, set) {
					t.Errorf("mode %s: only the admit may touch the peer set: %s", m, r)
				}
				continue
			}
			admits++
			slice := strings.Index(r, `socket cgroupv2 level 2 "pt.slice/pt-builds.slice" `)
			lookup := strings.Index(r, buildPeerKey+" "+set+" ")
			mark := strings.Index(r, "ct mark set ct mark | "+buildPeerMark)
			del := strings.Index(r, "delete "+set+" { "+buildPeerKey+" }")
			if slice < 0 || lookup < slice || mark < lookup || del < mark {
				t.Errorf("mode %s: the admit must check the slice, then the pair, then mark, then delete: %s", m, r)
			}
		}
		if admits != 1 {
			t.Fatalf("mode %s: want one admitting input rule, got %d", m, admits)
		}
	}
}

// The match level is the slice's depth and the pairing level the one below it,
// whatever the slice. systemd nests a dashed slice name: pt-builds.slice is
// pt.slice/pt-builds.slice, so the first generations' `level 1
// "pt-builds.slice"` matched a top-level cgroup only podman's leaves were in,
// and the wrapper, git and pull ran unfiltered (Dev, 2026-10-29).
func TestBuildGuardLevelsFollowTheSliceDepth(t *testing.T) {
	if BuildSlice != "pt.slice/pt-builds.slice" {
		t.Fatalf("BuildSlice = %q, want systemd's cgroup for pt-builds.slice", BuildSlice)
	}
	for _, c := range []struct {
		slice      string
		match, key int
	}{
		{"pt-builds.slice", 1, 2},
		{"pt.slice/pt-builds.slice", 2, 3},
		{"/pt.slice/pt-builds.slice/", 2, 3},
		{"a.slice/a-b.slice/a-b-c.slice", 3, 4},
	} {
		g := BuildGuard{Mode: ModeEnforce, Slice: c.slice}
		if got, want := g.sliceMatch(), fmt.Sprintf("socket cgroupv2 level %d %q", c.match, c.slice); got != want {
			t.Errorf("%s: match %q, want %q", c.slice, got, want)
		}
		if got, want := g.peerKey(), fmt.Sprintf("ct id . jhash socket cgroupv2 level %d mod 4294967295 seed 0x70746267", c.key); got != want {
			t.Errorf("%s: key %q, want %q", c.slice, got, want)
		}
	}
	// Moving the match is a new generation: an agent upgraded from #2229/#2243's
	// chains finds a foreign tag and rewrites both in one transaction.
	if BuildGuardTag(prodBuildGuard(ModeEnforce)) == BuildGuardTag(BuildGuard{Mode: ModeEnforce, Slice: "pt-builds.slice"}) {
		t.Fatal("the systemd-slice generation must tag differently from the top-level one")
	}
}

// The ruleset declares the peer set before either chain names it, as a dynamic
// set with a timeout, keyed so `nft -j` reports what verify expects.
func TestBuildGuardRulesetDeclaresThePeerSetFirst(t *testing.T) {
	s := BuildGuardRuleset(prodBuildGuard(ModeEnforce))
	decl := "add set inet platinum_filter pt_build_peer { typeof ct id . ct mark ; size 65536 ; flags dynamic,timeout ; timeout 5s ; }"
	i := strings.Index(s, decl)
	if i < 0 {
		t.Fatalf("ruleset does not declare the peer set:\n%s", s)
	}
	if j := strings.Index(s, "add chain "); j < i {
		t.Fatalf("the peer set must be declared before the chains whose rules name it:\n%s", s)
	}
	if !strings.Contains(decl, fmt.Sprintf("size %d ;", buildPeerSetSize)) || !strings.Contains(decl, fmt.Sprintf("timeout %ds ;", buildPeerSetTimeoutS)) {
		t.Fatalf("buildPeerSetSize/TimeoutS disagree with the spec: %s", decl)
	}
}

// The internal destinations H4 is about must each be covered by a drop (enforce)
// — proven against the rule text, with the live drop counters shown in the PR.
func TestBuildGuardCoversEveryInternalDestination(t *testing.T) {
	g := prodBuildGuard(ModeEnforce)
	joined := strings.Join(append(BuildGuardRules(g), BuildGuardInRules(g)...), "\n")
	for name, needle := range map[string]string{
		"host-local (agent RPC, node_exporter, ssh, edge, bridge gw)":    "fib daddr type local ct state new ct mark set ct mark | 0x10000000 add @pt_build_peer",
		"host-local, dropped on input unless the same build receives it": "ct mark & 0x10000000 == 0x10000000 counter name c_build_egr drop",
		"IPv4 cloud metadata / link-local":                               "ip daddr 169.254.0.0/16 counter name c_build_egr drop",
		"co-resident guests + RFC1918 (guest bridge is in 10/8)":         "10.0.0.0/8",
		"CGNAT / tailnet":                  "100.64.0.0/10",
		"IPv6 loopback / ULA / link-local": "::1, fc00::/7, fe80::/10",
		"IPv6 metadata embeddings":         "fd00:ec2::/64, 64:ff9b::/96, 2002:a9fe::/32",
	} {
		if !strings.Contains(joined, needle) {
			t.Errorf("no drop covers %s (looked for %q)", name, needle)
		}
	}
}

func TestBuildGuardAuditOnlyCounts(t *testing.T) {
	all := func(m Mode) []string {
		g := prodBuildGuard(m)
		return append(BuildGuardRules(g), BuildGuardInRules(g)...)
	}
	for _, r := range all(ModeAudit) {
		if strings.Contains(r, " drop") {
			t.Errorf("audit mode must never drop: %s", r)
		}
	}
	// Enforce must drop: host-local (on input), link-local, private v4, v6.
	drops := 0
	for _, r := range all(ModeEnforce) {
		if strings.HasSuffix(r, " drop") {
			drops++
		}
	}
	if drops != 4 {
		t.Fatalf("enforce must drop on all four internal classes, got %d", drops)
	}
}

func TestParseBuildGuardMode(t *testing.T) {
	for _, c := range []struct {
		in   string
		mode Mode
		ok   bool
	}{
		{"", ModeEnforce, true},
		{"enforce", ModeEnforce, true},
		{"audit", ModeAudit, true},
		{"AUDIT", ModeAudit, true},
		{"off", ModeEnforce, false}, // there is no off; unknown → enforce + warn
		{"nonsense", ModeEnforce, false},
	} {
		m, ok := ParseBuildGuardMode(c.in)
		if m != c.mode || ok != c.ok {
			t.Errorf("ParseBuildGuardMode(%q) = %s,%v; want %s,%v", c.in, m, ok, c.mode, c.ok)
		}
	}
}

func TestBuildGuardTagIdentifiesTheGeneration(t *testing.T) {
	a := BuildGuardTag(prodBuildGuard(ModeEnforce))
	b := BuildGuardTag(prodBuildGuard(ModeAudit))
	if a == b {
		t.Fatal("enforce and audit must tag differently")
	}
	if !strings.HasPrefix(a, "pt-bge ") {
		t.Fatalf("tag prefix wrong: %q", a)
	}
	// Slice name is part of the generation.
	c := BuildGuardTag(BuildGuard{Mode: ModeEnforce, Slice: "pt-other.slice"})
	if a == c {
		t.Fatal("a slice-name change must change the tag")
	}
	// One generation spans both chains: every rule of the ruleset carries it.
	g := prodBuildGuard(ModeEnforce)
	n := 0
	for _, l := range strings.Split(BuildGuardRuleset(g), "\n") {
		if strings.HasPrefix(l, "add rule ") {
			n++
			if !strings.HasSuffix(l, ` comment "`+a+`"`) {
				t.Errorf("rule outside the generation: %s", l)
			}
		}
	}
	if want := len(BuildGuardRules(g)) + len(BuildGuardInRules(g)); n != want {
		t.Fatalf("ruleset adds %d rules, want %d", n, want)
	}
}

// buildPeerSetJSON is the peer set as nft 1.0.9 reports it (`nft -j list set`
// on a Dev host).
const buildPeerSetJSON = `{"set":{"family":"inet","name":"pt_build_peer","table":"platinum_filter","type":["integer","mark"],"handle":2,"size":65536,"flags":["timeout","dynamic"],"timeout":5}}`

// buildGuardDoc is a minimal `nft -j` document for generation g: the peer set,
// both base chains plus their tagged rules, each drop rule carrying a drop
// verdict.
func buildGuardDoc(g BuildGuard) string {
	tag := BuildGuardTag(g)
	items := []string{buildPeerSetJSON}
	for _, c := range buildGuardChains(g) {
		items = append(items, `{"chain":{"name":"`+c.name+`","type":"filter","hook":"`+c.hook+`","prio":-10}}`)
		for _, r := range c.rules {
			verdict := `"accept":null`
			if strings.HasSuffix(r, " drop") {
				verdict = `"drop":null`
			}
			items = append(items, `{"rule":{"chain":"`+c.name+`","comment":"`+tag+`","expr":[{`+verdict+`}]}}`)
		}
	}
	return `{"nftables":[` + strings.Join(items, ",") + `]}`
}

// Verify accepts exactly the ruleset the ruleset-builder produces (parsed back
// from nft -j), rejects a tampered chain, and insists on a drop in enforce.
func TestVerifyBuildGuardRoundTrips(t *testing.T) {
	g := prodBuildGuard(ModeEnforce)
	doc := buildGuardDoc(g)
	parse := func(s string) *Doc {
		t.Helper()
		d, err := Parse([]byte(s))
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	if err := VerifyBuildGuard(parse(doc), g); err != nil {
		t.Fatalf("round-trip verify failed: %v", err)
	}
	if got := BuildGuardChainsNeedingRebuild(parse(doc)); len(got) != 0 {
		t.Fatalf("a correct generation flagged for rebuild: %v", got)
	}
	// Either chain on the wrong hook → rejected, and only that chain is rebuilt.
	for chain, bad := range map[string]string{
		BuildGuardChain:   strings.Replace(doc, `"hook":"output"`, `"hook":"forward"`, 1),
		BuildGuardInChain: strings.Replace(doc, `"hook":"input"`, `"hook":"prerouting"`, 1),
	} {
		db := parse(bad)
		if VerifyBuildGuard(db, g) == nil {
			t.Fatalf("%s on the wrong hook must not verify", chain)
		}
		if got := BuildGuardChainsNeedingRebuild(db); len(got) != 1 || got[0] != chain {
			t.Fatalf("wrong-hook %s: flagged %v for rebuild", chain, got)
		}
	}
	// The previous generations → reinstall: pt_build_out alone (#1869), and
	// both chains without the peer set (#2229, what every host runs today).
	old := parse(`{"nftables":[{"chain":{"name":"` + BuildGuardChain + `","type":"filter","hook":"output","prio":-10}},` +
		`{"rule":{"chain":"` + BuildGuardChain + `","comment":"pt-bge 0e90135e","expr":[{"drop":null}]}}]}`)
	if VerifyBuildGuard(old, g) == nil {
		t.Fatal("the output-only generation must not verify")
	}
	if got := BuildGuardChainsNeedingRebuild(old); len(got) != 0 {
		t.Fatalf("the output-only generation needs a reinstall, not a rebuild: %v", got)
	}
	unpaired := parse(strings.ReplaceAll(strings.Replace(doc, buildPeerSetJSON+",", "", 1), BuildGuardTag(g), "pt-bge c8e4a8f0"))
	if VerifyBuildGuard(unpaired, g) == nil {
		t.Fatal("the unpaired (#2229) generation must not verify")
	}
	if got := BuildGuardChainsNeedingRebuild(unpaired); len(got) != 0 {
		t.Fatalf("the unpaired generation needs a reinstall, not a rebuild: %v", got)
	}
	// An input chain that lost its drop does not pass in enforce.
	in := strings.Index(doc, `{"chain":{"name":"`+BuildGuardInChain)
	if VerifyBuildGuard(parse(doc[:in]+strings.ReplaceAll(doc[in:], `"drop":null`, `"accept":null`)), g) == nil {
		t.Fatal("an input chain without its drop must not verify in enforce")
	}
	// An untagged rule added to the input chain → rejected.
	extra := strings.TrimSuffix(doc, "]}") + `,{"rule":{"chain":"` + BuildGuardInChain + `","expr":[{"accept":null}]}}]}`
	if VerifyBuildGuard(parse(extra), g) == nil {
		t.Fatal("an untagged rule in the input chain must not verify")
	}
	// A missing chain → not present.
	empty := parse(`{"nftables":[]}`)
	if VerifyBuildGuard(empty, g) == nil {
		t.Fatal("a missing chain must not verify")
	}
	if len(BuildGuardChainsNeedingRebuild(empty)) != 0 {
		t.Fatal("a missing chain needs install, not rebuild")
	}
}

// The peer set is part of the generation: chains that name it without it (an
// older agent's rollback deleted nothing, but a hand-edit could), or a set that
// drifted, fail verification so the next cycle re-applies.
func TestVerifyBuildGuardChecksThePeerSet(t *testing.T) {
	g := prodBuildGuard(ModeEnforce)
	doc := buildGuardDoc(g)
	parse := func(s string) *Doc {
		t.Helper()
		d, err := Parse([]byte(s))
		if err != nil {
			t.Fatalf("parse: %v", err)
		}
		return d
	}
	for name, mutate := range map[string]func(string) string{
		"set missing":     func(s string) string { return strings.Replace(s, buildPeerSetJSON+",", "", 1) },
		"other key":       func(s string) string { return strings.Replace(s, `["integer","mark"]`, `["integer","cgroupsv2"]`, 1) },
		"timeout drifted": func(s string) string { return strings.Replace(s, `"timeout":5}`, `"timeout":9}`, 1) },
		"size drifted":    func(s string) string { return strings.Replace(s, `"size":65536`, `"size":1024`, 1) },
		"not dynamic": func(s string) string {
			return strings.Replace(s, `"flags":["timeout","dynamic"]`, `"flags":["timeout"]`, 1)
		},
		"no timeout at all": func(s string) string { return strings.Replace(s, `,"timeout":5}`, `}`, 1) },
	} {
		bad := mutate(doc)
		if bad == doc {
			t.Fatalf("%s: mutation did not apply", name)
		}
		if VerifyBuildGuard(parse(bad), g) == nil {
			t.Errorf("%s: must not verify", name)
		}
	}
	// A shape this package does not expect fails only this check, never Parse,
	// which l2iso and the guest-input guard read the same document through.
	odd := strings.Replace(doc, `"timeout":5}`, `"timeout":{"ms":5000}}`, 1)
	d := parse(odd)
	if VerifyBuildGuard(d, g) == nil {
		t.Error("an unreadable timeout must not verify")
	}
	if !d.HasChain(BuildGuardChain) || !d.HasSet(BuildGuardPeerSet) {
		t.Error("the rest of the document must still be readable")
	}
	// A single flag may come as a bare string; both flags are still required.
	if VerifyBuildGuard(parse(strings.Replace(doc, `["timeout","dynamic"]`, `"dynamic"`, 1)), g) == nil {
		t.Error("a set missing the timeout flag must not verify")
	}
}
