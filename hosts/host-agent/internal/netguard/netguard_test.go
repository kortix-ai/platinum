package netguard

import (
	"flag"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

var updateFixture = flag.Bool("update", false, "rewrite testdata/guard.nft")

const testSubnet = "10.42.0.0/16"

// Every argv element handed to nft must be a single, separator-free token. nft
// joins its argv into one buffer and re-parses it, so a token carrying a space
// or a `;` would execute extra statements as root.
var tokenRe = regexp.MustCompile(`^[A-Za-z0-9_.,/:{}-]+$`)

func join(rules [][]string) []string {
	out := make([]string, len(rules))
	for i, r := range rules {
		out[i] = strings.Join(r, " ")
	}
	return out
}

func contains(rules [][]string, substr string) bool {
	for _, r := range join(rules) {
		if strings.Contains(r, substr) {
			return true
		}
	}
	return false
}

func indexOf(rules [][]string, substr string) int {
	for i, r := range join(rules) {
		if strings.Contains(r, substr) {
			return i
		}
	}
	return -1
}

func TestGuardLinkLocalIsFirstRule(t *testing.T) {
	rules, _ := Rules(ModeDrop, testSubnet, nil, false)
	if len(rules) == 0 {
		t.Fatal("no rules emitted")
	}
	if first := strings.Join(rules[0], " "); !strings.HasPrefix(first, "ip daddr 169.254.0.0/16") {
		t.Fatalf("first rule must be the IPv4 link-local rule, got %q", first)
	}
}

func TestGuardCoversEveryMetadataDestination(t *testing.T) {
	rules, _ := Rules(ModeDrop, testSubnet, nil, false)
	for _, want := range []string{
		"169.254.0.0/16", "fe80::/10", "64:ff9b::/96",
		"2002:a9fe::/32", "fd00:ec2::/64", "192.0.0.192/32", "127.0.0.0/8",
	} {
		if !contains(rules, want) {
			t.Errorf("missing always-on destination %s", want)
		}
	}
}

func TestGuardEveryRuleCarriesCounter(t *testing.T) {
	for _, mode := range []string{ModeCounter, ModeDrop} {
		rules, _ := Rules(mode, testSubnet, []string{"203.0.113.0/24"}, true)
		for _, r := range join(rules) {
			if strings.HasPrefix(r, "ct state ") {
				continue // pass-through, nothing to count
			}
			if !strings.Contains(r, "counter") {
				t.Errorf("mode=%s rule without counter: %q", mode, r)
			}
		}
	}
}

func TestGuardCounterModeEmitsNoDropToken(t *testing.T) {
	rules, _ := Rules(ModeCounter, testSubnet, []string{"203.0.113.0/24"}, false)
	for _, r := range join(rules) {
		if strings.Contains(r, "drop") {
			t.Errorf("counter mode must not emit a verdict, got %q", r)
		}
	}
}

func TestGuardDropModeDropsEveryAlwaysOnRule(t *testing.T) {
	rules, _ := Rules(ModeDrop, testSubnet, nil, false)
	if len(rules) != len(AlwaysOn)+1 {
		t.Fatalf("expected %d rules, got %d", len(AlwaysOn)+1, len(rules))
	}
	for _, r := range join(rules) {
		if strings.HasPrefix(r, "ct state ") {
			continue
		}
		if !strings.HasSuffix(r, " counter drop") {
			t.Errorf("drop-mode rule must end in `counter drop`, got %q", r)
		}
	}
}

func TestGuardCtStateSitsBetweenAlwaysOnAndExtras(t *testing.T) {
	rules, _ := Rules(ModeDrop, testSubnet, []string{"203.0.113.0/24"}, false)
	ct := indexOf(rules, "ct state established,related accept")
	if ct < 0 {
		t.Fatal("ct state accept rule missing")
	}
	linkLocal := indexOf(rules, "169.254.0.0/16")
	extra := indexOf(rules, "203.0.113.0/24")
	if linkLocal >= ct {
		t.Errorf("ct accept (%d) must come after the always-on rules (%d)", ct, linkLocal)
	}
	if ct >= extra {
		t.Errorf("ct accept (%d) must come before the operator extras (%d)", ct, extra)
	}
	if ct != len(AlwaysOn) {
		t.Errorf("ct accept at index %d, expected %d", ct, len(AlwaysOn))
	}
}

func TestGuardOperatorExtraIsSourceQualified(t *testing.T) {
	rules, skipped := Rules(ModeDrop, testSubnet, []string{"203.0.113.0/24"}, false)
	if len(skipped) != 0 {
		t.Fatalf("valid extra was skipped: %v", skipped)
	}
	i := indexOf(rules, "203.0.113.0/24")
	got := strings.Join(rules[i], " ")
	want := "ip saddr 10.42.0.0/16 ip daddr 203.0.113.0/24 counter drop"
	if got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestGuardRejectsHostileExtrasWithoutAbortingTheRest(t *testing.T) {
	bad := []string{
		"1.1.1.1/32 accept ; flush ruleset", // statement injection
		"1.1.1.1/32;flush ruleset",
		"1.1.1.1/32\nflush ruleset",
		"$(reboot)/32",
		"not-a-cidr",
		"10.0.0.5/8", // host bits set
		"8.8.8.8",    // not a CIDR
	}
	baseline, _ := Rules(ModeDrop, testSubnet, nil, false)
	rules, skipped := Rules(ModeDrop, testSubnet, append(append([]string{}, bad...), "203.0.113.0/24"), false)
	if len(skipped) != len(bad) {
		t.Fatalf("expected %d skipped, got %d (%v)", len(bad), len(skipped), skipped)
	}
	if len(rules) != len(baseline)+1 {
		t.Fatalf("expected exactly one extra to survive, got %d rules (baseline %d)", len(rules), len(baseline))
	}
	for _, r := range join(rules) {
		for _, frag := range []string{"flush", "accept ;", "not-a-cidr", "8.8.8.8", "10.0.0.5", "reboot"} {
			if strings.Contains(r, frag) {
				t.Errorf("hostile fragment %q survived into rule %q", frag, r)
			}
		}
	}
	if !contains(rules, "203.0.113.0/24") {
		t.Error("a bad entry aborted the valid ones")
	}
}

func TestGuardEveryTokenIsSeparatorFree(t *testing.T) {
	rules, _ := Rules(ModeDrop, testSubnet, []string{"203.0.113.0/24", "2001:db8::/32"}, true)
	for _, r := range rules {
		for _, tok := range r {
			if !tokenRe.MatchString(tok) {
				t.Errorf("token %q is not separator-free", tok)
			}
		}
	}
}

func TestGuardIPv6ExtraIsDestinationOnly(t *testing.T) {
	rules, _ := Rules(ModeDrop, testSubnet, []string{"2001:db8::/32"}, false)
	i := indexOf(rules, "2001:db8::/32")
	if i < 0 {
		t.Fatal("valid IPv6 extra was dropped")
	}
	if got, want := strings.Join(rules[i], " "), "ip6 daddr 2001:db8::/32 counter drop"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// If this breaks, the 60s re-apply loop flush-rebuilds forever and there is a
// window every minute with no guard installed.
func TestGuardRejectModeRejectsEveryAlwaysOnRule(t *testing.T) {
	rules, _ := Rules(ModeReject, testSubnet, []string{"203.0.113.0/24", "2001:db8::/32"}, false)
	if len(rules) != len(AlwaysOn)+1+2 {
		t.Fatalf("expected %d rules, got %d", len(AlwaysOn)+3, len(rules))
	}
	for _, r := range join(rules) {
		switch {
		case strings.HasPrefix(r, "ct state "):
		case strings.HasPrefix(r, "ip6 "):
			if !strings.HasSuffix(r, " counter reject with icmpv6 port-unreachable") {
				t.Errorf("reject-mode ip6 rule must end in the icmpv6 reject, got %q", r)
			}
		default:
			if !strings.HasSuffix(r, " counter reject with icmp port-unreachable") {
				t.Errorf("reject-mode ip rule must end in the icmp reject, got %q", r)
			}
		}
		if strings.Contains(r, " drop") {
			t.Errorf("reject mode must not drop, got %q", r)
		}
	}
}

func TestGuardNormalizeRuleRoundTripsNftOutput(t *testing.T) {
	cases := []struct{ built, printed string }{
		{"ip daddr 169.254.0.0/16 counter drop",
			"ip daddr 169.254.0.0/16 counter packets 12 bytes 704 drop"},
		{"ip daddr 192.0.0.192/32 counter",
			"ip daddr 192.0.0.192 counter packets 0 bytes 0"},
		{"ct state established,related accept",
			"ct state established,related accept # handle 7"},
		{"ip saddr 10.42.0.0/16 ip daddr 203.0.113.0/24 counter drop",
			"ip saddr 10.42.0.0/16 ip daddr 203.0.113.0/24 counter packets 3 bytes 180 drop"},
		{"ct state established,related accept",
			"ct state { established, related } accept"},
		// Captured from nft 1.0.9 on a Dev host: `reject` is printed with its
		// implied ICMP type, which is why Rules spells it out.
		{"ip daddr 169.254.0.0/16 counter reject with icmp port-unreachable",
			"ip daddr 169.254.0.0/16 counter packets 0 bytes 0 reject with icmp port-unreachable"},
		{"ip6 daddr fe80::/10 counter reject with icmpv6 port-unreachable",
			"ip6 daddr fe80::/10 counter packets 0 bytes 0 reject with icmpv6 port-unreachable"},
	}
	for _, c := range cases {
		if a, b := NormalizeRule(c.built), NormalizeRule(c.printed); a != b {
			t.Errorf("normalize mismatch:\n  built   %q -> %q\n  printed %q -> %q", c.built, a, c.printed, b)
		}
	}
}

func TestGuardValidCIDRFamilies(t *testing.T) {
	if fam, ok := ValidCIDR("203.0.113.0/24"); !ok || fam != "ip" {
		t.Errorf("v4: got %q %v", fam, ok)
	}
	if fam, ok := ValidCIDR("2001:db8::/32"); !ok || fam != "ip6" {
		t.Errorf("v6: got %q %v", fam, ok)
	}
	if _, ok := ValidCIDR("2001:db8::1/32"); ok {
		t.Error("v6 with host bits should be rejected")
	}
}

func TestGuardNormalizeMode(t *testing.T) {
	for in, want := range map[string]string{
		"":          ModeReject,
		"  ":        ModeReject,
		"counter":   ModeCounter,
		" COUNTER ": ModeCounter,
		"DROP":      ModeDrop,
		" drop  ":   ModeDrop,
		"reject":    ModeReject,
		" REJECT ":  ModeReject,
		"nonsense":  ModeReject,
		"enforce":   ModeReject,
	} {
		got, ok := NormalizeMode(in)
		if got != want {
			t.Errorf("NormalizeMode(%q) = %q, want %q", in, got, want)
		}
		if (in == "nonsense" || in == "enforce") && ok {
			t.Errorf("NormalizeMode(%q) should report not-understood", in)
		}
	}
}

func TestGuardParseCIDRList(t *testing.T) {
	got := ParseCIDRList(" 1.0.0.0/8 , ,2.0.0.0/8 ")
	if len(got) != 2 || got[0] != "1.0.0.0/8" || got[1] != "2.0.0.0/8" {
		t.Errorf("got %v", got)
	}
	if ParseCIDRList("  ") != nil {
		t.Error("blank list should be nil")
	}
}

// Golden fixture. CI feeds testdata/guard.nft to `nft --check -f -` on a Linux
// runner, which is the only check that proves nft actually accepts a second
// forward base chain at priority -10 in the same table. Regenerate with
// `go test ./internal/netguard/ -run TestGuardDocument -update`.
func TestGuardDocumentMatchesFixture(t *testing.T) {
	got := Document(ModeDrop, testSubnet, []string{"203.0.113.0/24"}, true)
	path := filepath.Join("testdata", "guard.nft")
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
		t.Errorf("guard document drifted from testdata/guard.nft:\n--- got ---\n%s\n--- want ---\n%s", got, want)
	}
}

// A guest may not open :25 (SMTPPort): a free sign-up's box is otherwise a spam
// relay on the host's own address, which the US and fast hosts' providers do
// not filter (measured 2026-11-15).
func TestGuardSMTPRefusesGuestMailRelay(t *testing.T) {
	rules, _ := Rules(ModeReject, testSubnet, nil, true)
	got := join(rules)
	for _, want := range []string{
		"ip saddr 10.42.0.0/16 tcp dport 25 counter reject with tcp reset",
		"ip6 saddr fd11:17ec:184c::/64 tcp dport 25 counter reject with tcp reset",
	} {
		found := false
		for _, r := range got {
			if r == want {
				found = true
			}
		}
		if !found {
			t.Errorf("missing %q in %q", want, got)
		}
	}
}

// Source-qualified, so a tenant's exposed mail server (DNAT'd inbound, the
// client is the source) still answers; and only :25, so the authenticated
// submission ports a guest's mailer logs in to stay open.
func TestGuardSMTPLeavesInboundAndSubmissionAlone(t *testing.T) {
	rules, _ := Rules(ModeReject, testSubnet, nil, true)
	for _, r := range join(rules) {
		if !strings.Contains(r, "dport") {
			continue
		}
		if !strings.HasPrefix(r, "ip saddr 10.42.0.0/16 ") && !strings.HasPrefix(r, "ip6 saddr "+GuestPrefix6+" ") {
			t.Errorf("a port rule must be guest-sourced: %q", r)
		}
		if strings.Contains(r, "465") || strings.Contains(r, "587") {
			t.Errorf("submission ports must stay open: %q", r)
		}
	}
}

// Before the established accept, so a relay session open at rollout is cut.
func TestGuardSMTPSitsBeforeEstablishedAccept(t *testing.T) {
	rules, _ := Rules(ModeDrop, testSubnet, []string{"203.0.113.0/24"}, true)
	ct := indexOf(rules, "ct state established,related accept")
	v4, v6 := indexOf(rules, "ip saddr 10.42.0.0/16 tcp dport 25"), indexOf(rules, "ip6 saddr")
	if v4 < 0 || v6 < 0 || v4 > ct || v6 > ct {
		t.Fatalf("smtp rules (%d, %d) must precede the established accept (%d)", v4, v6, ct)
	}
	if ct != len(AlwaysOn)+2 {
		t.Errorf("ct accept at %d, expected %d", ct, len(AlwaysOn)+2)
	}
}

// The metadata mode never opens mail relay: an operator's `counter` (observe
// link-local) still refuses :25. Only the explicit smtp=false omits it.
func TestGuardSMTPIgnoresTheMetadataMode(t *testing.T) {
	for _, mode := range []string{ModeCounter, ModeDrop, ModeReject} {
		rules, _ := Rules(mode, testSubnet, nil, true)
		if i := indexOf(rules, "tcp dport 25"); i < 0 || !strings.HasSuffix(strings.Join(rules[i], " "), "reject with tcp reset") {
			t.Errorf("mode=%s: smtp must reject with a reset, got %v", mode, rules)
		}
	}
	rules, _ := Rules(ModeReject, testSubnet, nil, false)
	if indexOf(rules, "dport") >= 0 {
		t.Errorf("smtp=false must emit no port rule: %v", rules)
	}
}

// nft 1.0.9 (Ubuntu 24.04 hosts) echoed these exact lines for the two rules on
// a dev host, 2026-11-15; the 60 s read-back must see them as unchanged, or the
// chain is flushed and rebuilt every tick.
func TestGuardSMTPRoundTripsNftOutput(t *testing.T) {
	echoed := []string{
		"ip saddr 10.42.0.0/16 tcp dport 25 counter packets 0 bytes 0 reject with tcp reset",
		"ip6 saddr fd11:17ec:184c::/64 tcp dport 25 counter packets 7 bytes 420 reject with tcp reset",
	}
	built := NormalizeRules(SMTPRules(testSubnet))
	for i, e := range echoed {
		if got := NormalizeRule(e); got != built[i] {
			t.Errorf("read-back %q normalised to %q, built %q", e, got, built[i])
		}
	}
}

func TestGuardGuestPrefix6MatchesL2iso(t *testing.T) {
	if GuestPrefix6 != l2iso.GuestPrefix6 {
		t.Fatalf("netguard.GuestPrefix6 %q != l2iso.GuestPrefix6 %q", GuestPrefix6, l2iso.GuestPrefix6)
	}
}
