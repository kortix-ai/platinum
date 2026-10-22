package l2iso

import (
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

// Golden fixture. CI (quality.yml nft-syntax) creates /sys/fs/cgroup/pt-builds.slice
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
	got := BuildGuardRules(prodBuildGuard(ModeEnforce))
	cg := `socket cgroupv2 level 1 "pt-builds.slice"`
	want := []string{
		cg + " meta l4proto { tcp, udp } th dport 53 ip daddr { 127.0.0.53, 127.0.0.54 } accept",
		cg + " fib daddr type local counter name c_build_egr drop",
		cg + " ip daddr 169.254.0.0/16 counter name c_build_egr drop",
		cg + " ip daddr { 10.0.0.0/8, 100.64.0.0/10, 172.16.0.0/12, 192.168.0.0/16 } counter name c_build_egr drop",
		cg + " ip6 daddr { ::1, fc00::/7, fe80::/10, fd00:ec2::/64, 64:ff9b::/96, 2002:a9fe::/32 } counter name c_build_egr drop",
	}
	if len(got) != len(want) {
		t.Fatalf("rule count %d, want %d:\n%s", len(got), len(want), strings.Join(got, "\n"))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("rule %d:\n got: %s\nwant: %s", i, got[i], want[i])
		}
	}
}

// Every rule is gated on the build cgroup: a non-build socket (the agent, CH,
// sshd, a sandbox's own egress) matches nothing and falls through to accept, so
// the chain can only ever touch build-originated traffic. This is the whole
// reason it is safe to put a drop on the shared OUTPUT hook.
func TestBuildGuardEveryRuleIsGatedOnTheBuildCgroup(t *testing.T) {
	for _, m := range []Mode{ModeEnforce, ModeAudit} {
		for _, r := range BuildGuardRules(prodBuildGuard(m)) {
			if !strings.HasPrefix(r, `socket cgroupv2 level 1 "pt-builds.slice" `) {
				t.Fatalf("mode %s: a rule is not scoped to the build cgroup: %q", m, r)
			}
		}
	}
}

// Public egress and DNS are NOT in the rule set: a build reaching a public IP on
// any port, or the host stub resolver on 53, falls through to the chain's accept
// policy. The only accept rule is the DNS carve-out; everything explicit drops.
func TestBuildGuardAllowsPublicEgressAndDNSByFallthrough(t *testing.T) {
	rules := BuildGuardRules(prodBuildGuard(ModeEnforce))
	accepts := 0
	for _, r := range rules {
		if strings.HasSuffix(r, " accept") {
			accepts++
			if !strings.Contains(r, "dport 53") {
				t.Errorf("the only accept must be the DNS carve-out, got: %s", r)
			}
		}
	}
	if accepts != 1 {
		t.Fatalf("want exactly one (DNS) accept rule, got %d", accepts)
	}
	// No rule names a public destination: public egress is the fallthrough.
	for _, r := range rules {
		if strings.Contains(r, "0.0.0.0/0") || strings.Contains(r, "::/0") {
			t.Errorf("a rule matches all addresses — public egress must be fallthrough, not a rule: %s", r)
		}
	}
}

// The internal destinations H4 is about must each be covered by a drop (enforce)
// — proven against the rule text, with the live drop counters shown in the PR.
func TestBuildGuardCoversEveryInternalDestination(t *testing.T) {
	joined := strings.Join(BuildGuardRules(prodBuildGuard(ModeEnforce)), "\n")
	for name, needle := range map[string]string{
		"host-local (agent RPC, node_exporter, ssh, edge, bridge gw)": "fib daddr type local counter name c_build_egr drop",
		"IPv4 cloud metadata / link-local":                            "ip daddr 169.254.0.0/16 counter name c_build_egr drop",
		"co-resident guests + RFC1918 (guest bridge is in 10/8)":      "10.0.0.0/8",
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
	for _, r := range BuildGuardRules(prodBuildGuard(ModeAudit)) {
		if strings.Contains(r, " drop") {
			t.Errorf("audit mode must never drop: %s", r)
		}
	}
	// Enforce must drop.
	drops := 0
	for _, r := range BuildGuardRules(prodBuildGuard(ModeEnforce)) {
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
	a := BuildGuardTag(BuildGuardRules(prodBuildGuard(ModeEnforce)))
	b := BuildGuardTag(BuildGuardRules(prodBuildGuard(ModeAudit)))
	if a == b {
		t.Fatal("enforce and audit must tag differently")
	}
	if !strings.HasPrefix(a, "pt-bge ") {
		t.Fatalf("tag prefix wrong: %q", a)
	}
	// Slice name is part of the generation.
	c := BuildGuardTag(BuildGuardRules(BuildGuard{Mode: ModeEnforce, Slice: "pt-other.slice"}))
	if a == c {
		t.Fatal("a slice-name change must change the tag")
	}
}

// Verify accepts exactly the ruleset the ruleset-builder produces (parsed back
// from nft -j), rejects a tampered chain, and insists on a drop in enforce.
func TestVerifyBuildGuardRoundTrips(t *testing.T) {
	g := prodBuildGuard(ModeEnforce)
	tag := BuildGuardTag(BuildGuardRules(g))
	// Minimal nft -j document: a base output chain at the right priority plus the
	// tagged rules (one carrying a drop verdict).
	var rulesJSON []string
	for i, r := range BuildGuardRules(g) {
		verdict := `"accept":null`
		if strings.HasSuffix(r, " drop") {
			verdict = `"drop":null`
		}
		rulesJSON = append(rulesJSON, `{"rule":{"chain":"`+BuildGuardChain+`","comment":"`+tag+`","expr":[{`+verdict+`}]}}`)
		_ = i
	}
	doc := `{"nftables":[` +
		`{"chain":{"name":"` + BuildGuardChain + `","type":"filter","hook":"output","prio":-10}},` +
		strings.Join(rulesJSON, ",") + `]}`
	d, err := Parse([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	if err := VerifyBuildGuard(d, g); err != nil {
		t.Fatalf("round-trip verify failed: %v", err)
	}
	// Wrong hook → rejected.
	bad := strings.Replace(doc, `"hook":"output"`, `"hook":"input"`, 1)
	db, _ := Parse([]byte(bad))
	if VerifyBuildGuard(db, g) == nil {
		t.Fatal("a chain on the wrong hook must not verify")
	}
	if !BuildGuardChainNeedsRebuild(db) {
		t.Fatal("a wrong-hook chain must be flagged for rebuild")
	}
	// A missing chain → not present.
	empty, _ := Parse([]byte(`{"nftables":[]}`))
	if VerifyBuildGuard(empty, g) == nil {
		t.Fatal("a missing chain must not verify")
	}
	if BuildGuardChainNeedsRebuild(empty) {
		t.Fatal("a missing chain needs install, not rebuild")
	}
}
