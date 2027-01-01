package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// applyEgressChain writes the per-TAP chain, its rules and its forward jumps in
// ONE nft transaction, and falls back to one command at a time if nft refuses
// the script. See applyEgressChain in egress.go.

func mustPolicy(t *testing.T, w egresspolicy.Wire) *egresspolicy.Policy {
	t.Helper()
	p, err := egresspolicy.Parse(w)
	if err != nil {
		t.Fatalf("Parse(%+v): %v", w, err)
	}
	return p
}

// fakeNft puts an `nft` on PATH that appends every invocation (and a script's
// stdin) to a log, answers `-a list chain … forward` with forward, and fails
// `-f -` when failScript is set.
func fakeNft(t *testing.T, forward string, failScript bool) (logPath string) {
	t.Helper()
	dir := t.TempDir()
	logPath = filepath.Join(dir, "nft.log")
	fail := "true"
	if failScript {
		fail = "exit 1"
	}
	script := "#!/bin/sh\n" +
		"echo \"ARGS $*\" >> " + logPath + "\n" +
		"if [ \"$1\" = \"-f\" ]; then cat >> " + logPath + "; " + fail + "; fi\n" +
		"if [ \"$1\" = \"-a\" ]; then cat <<'EOF'\n" + forward + "\nEOF\nfi\n" +
		"exit 0\n"
	if err := os.WriteFile(filepath.Join(dir, "nft"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return logPath
}

func nftInvocations(t *testing.T, logPath string) (args []string, all string) {
	t.Helper()
	b, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "ARGS ") {
			args = append(args, strings.TrimPrefix(l, "ARGS "))
		}
	}
	return args, string(b)
}

func TestEgressChainScriptKeepsTheStepOrder(t *testing.T) {
	open := mustPolicy(t, egresspolicy.Wire{V: 2})
	got := egressChainScript("egress_pt_tap_1", "10.42.0.9", open, []string{"42"})
	lines := strings.Split(strings.TrimSuffix(got, "\n"), "\n")
	if lines[0] != "add chain inet platinum_filter egress_pt_tap_1" || lines[1] != "flush chain inet platinum_filter egress_pt_tap_1" {
		t.Fatalf("script must create then flush the chain first:\n%s", got)
	}
	if strings.Contains(got, "nfproto ipv6") {
		t.Fatalf("an open policy refuses no IPv6:\n%s", got)
	}
	first := "add rule inet platinum_filter egress_pt_tap_1 " + strings.Join(open.FilterRules()[0], " ")
	if lines[2] != first {
		t.Fatalf("the cross-tenant drop must be the chain's first rule, got %q want %q", lines[2], first)
	}
	del, ins := strings.Index(got, "delete rule inet platinum_filter forward handle 42"), strings.Index(got, "insert rule inet platinum_filter forward ip saddr 10.42.0.9 jump egress_pt_tap_1")
	if del < 0 || ins < 0 || del > ins {
		t.Fatalf("the stale jump must be deleted before the new jump is inserted:\n%s", got)
	}

	restricted := mustPolicy(t, egresspolicy.Wire{V: 2, Allow: []string{"203.0.113.0/24"}, Deny: []string{"0.0.0.0/0"}})
	got = egressChainScript("egress_pt_tap_1", "10.42.0.9", restricted, nil)
	lines = strings.Split(got, "\n")
	if !strings.Contains(lines[2], "meta nfproto ipv6 counter reject with icmpv6 type admin-prohibited") {
		t.Fatalf("a restricting policy refuses IPv6 before any other rule:\n%s", got)
	}
	for _, r := range restricted.FilterRules() {
		if !strings.Contains(got, "add rule inet platinum_filter egress_pt_tap_1 "+strings.Join(r, " ")+"\n") {
			t.Fatalf("rule %v missing from the script:\n%s", r, got)
		}
	}
}

// A managed-proxy browser's chain (egresspolicy.Wire.WebOnly): IPv6 refused,
// DNS to its two resolvers, and a logged drop as the last rule, so nothing but
// the proxied :80/:443 and that DNS leaves the sandbox. The same script for the
// policy without webOnly still ends in accept.
func TestEgressChainScriptWebOnlyEndsInADrop(t *testing.T) {
	// With and without an NFLOG listener on this host (dropLogPrefix).
	dropLogOnce.Do(func() {})
	prev := dropLogBound.Load()
	t.Cleanup(func() { dropLogBound.Store(prev) })
	w := egresspolicy.Wire{V: 2, Proxy: true, Upstream: true, WebOnly: true, AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"}}
	for _, bound := range []bool{false, true} {
		dropLogBound.Store(bound)
		got := egressChainScript("egress_pt_tap_1", "10.42.0.9", mustPolicy(t, w), nil)
		var rules []string
		for _, l := range strings.Split(got, "\n") {
			if strings.HasPrefix(l, "add rule inet platinum_filter egress_pt_tap_1 ") {
				rules = append(rules, strings.TrimPrefix(l, "add rule inet platinum_filter egress_pt_tap_1 "))
			}
		}
		first := 0
		if bound {
			first = 1 // the IPv6 refusal's own log copy
		}
		if len(rules) < 3 || !strings.Contains(rules[first], "nfproto ipv6 counter reject") {
			t.Fatalf("IPv6 must be refused first (log listener %v):\n%s", bound, got)
		}
		if rules[len(rules)-1] != "drop" || strings.Contains(rules[len(rules)-2], "log group 4210") != bound {
			t.Fatalf("a webOnly chain must end in a drop, logged when a listener is bound (%v):\n%s", bound, got)
		}
		for _, r := range rules {
			if r == "accept" {
				t.Fatalf("a webOnly chain has an accept-everything rule:\n%s", got)
			}
		}
		if !strings.Contains(got, "ip daddr 8.8.8.8/32 udp dport 53 accept") {
			t.Fatalf("DNS to the image's resolvers must stay open:\n%s", got)
		}
	}
	dropLogBound.Store(false)
	w.WebOnly = false
	if plain := egressChainScript("egress_pt_tap_1", "10.42.0.9", mustPolicy(t, w), nil); !strings.Contains(plain, "add rule inet platinum_filter egress_pt_tap_1 accept\n") {
		t.Fatalf("the upstream without webOnly must keep its terminal accept:\n%s", plain)
	}
}

func TestEgressChainIsOneTransaction(t *testing.T) {
	forward := strings.Join([]string{
		"table inet platinum_filter {",
		"	chain forward {",
		"		ip saddr 10.42.0.9 jump egress_pt_tap_1 # handle 42",
		"		ip saddr 10.42.0.77 jump egress_pt_tap_2 # handle 7",
		"	}",
		"}",
	}, "\n")
	logPath := fakeNft(t, forward, false)
	if err := applyEgressChain("egress_pt_tap_1", "pt-tap-1", "10.42.0.9", mustPolicy(t, egresspolicy.Wire{V: 2})); err != nil {
		t.Fatal(err)
	}
	args, all := nftInvocations(t, logPath)
	if len(args) != 2 || !strings.HasPrefix(args[0], "-a list chain inet platinum_filter forward") || args[1] != "-f -" {
		t.Fatalf("want one list and one script, got %d nft processes: %q", len(args), args)
	}
	if !strings.Contains(all, "delete rule inet platinum_filter forward handle 42") {
		t.Fatalf("this sandbox's stale jump was not removed:\n%s", all)
	}
	if strings.Contains(all, "handle 7") {
		t.Fatalf("another sandbox's jump was touched:\n%s", all)
	}
}

func TestEgressChainFallsBackStepByStepWhenTheScriptIsRefused(t *testing.T) {
	logPath := fakeNft(t, "", true)
	if err := applyEgressChain("egress_pt_tap_1", "pt-tap-1", "10.42.0.9", mustPolicy(t, egresspolicy.Wire{V: 2})); err != nil {
		t.Fatalf("fallback failed: %v", err)
	}
	args, _ := nftInvocations(t, logPath)
	want := []string{
		"add chain inet platinum_filter egress_pt_tap_1",
		"flush chain inet platinum_filter egress_pt_tap_1",
		"insert rule inet platinum_filter forward ip saddr 10.42.0.9 jump egress_pt_tap_1",
	}
	joined := strings.Join(args, "\n")
	for _, w := range want {
		if !strings.Contains(joined, w) {
			t.Fatalf("fallback did not run %q; nft saw:\n%s", w, joined)
		}
	}
}
