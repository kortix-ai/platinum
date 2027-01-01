package rcrelay

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"sort"
	"sync"
	"testing"
)

// legacyFirewallAdmits is FirewallAdmits as it was before Compile/Admits (gh/main): the ruleset read and
// evaluated in one call. The tests below hold the split to its verdicts, word for word.
func legacyFirewallAdmits(ruleset []byte, p Probe) (ok bool, why string, err error) {
	var doc struct {
		Nftables []map[string]json.RawMessage `json:"nftables"`
	}
	if err := json.Unmarshal(ruleset, &doc); err != nil {
		return false, "", fmt.Errorf("nft ruleset: %w", err)
	}
	if doc.Nftables == nil {
		return false, "", fmt.Errorf("nft ruleset: no nftables array")
	}
	ev := &fwEval{p: p, rules: map[chainKey][][]json.RawMessage{}, chains: map[chainKey]bool{}}
	var bases []fwChain
	for _, o := range doc.Nftables {
		if raw, ok := o["chain"]; ok {
			var c fwChain
			if err := json.Unmarshal(raw, &c); err != nil {
				return false, "", fmt.Errorf("nft chain: %w", err)
			}
			ev.chains[c.key()] = true
			if c.sees(p.Iface) {
				bases = append(bases, c)
			}
		}
		if raw, ok := o["rule"]; ok {
			var r struct {
				Family string            `json:"family"`
				Table  string            `json:"table"`
				Chain  string            `json:"chain"`
				Expr   []json.RawMessage `json:"expr"`
			}
			if err := json.Unmarshal(raw, &r); err != nil {
				return false, "", fmt.Errorf("nft rule: %w", err)
			}
			k := chainKey{r.Family, r.Table, r.Chain}
			ev.rules[k] = append(ev.rules[k], r.Expr)
		}
	}
	// The packet's order: ingress, prerouting, input, each by priority. Marks
	// set on the way are then unknown to the chains after.
	sort.SliceStable(bases, func(i, j int) bool {
		if a, b := hookRank[bases[i].Hook], hookRank[bases[j].Hook]; a != b {
			return a < b
		}
		return bases[i].Prio < bases[j].Prio
	})
	for _, c := range bases {
		out := ev.chain(c.key(), 0)
		if out&outReturn != 0 {
			// Off the end of a base chain: its policy decides.
			if c.Policy == "drop" {
				out |= outDrop
			} else {
				out |= outAccept
			}
		}
		if out&outDrop != 0 {
			return false, fmt.Sprintf("%s %s %s (hook %s, priority %d) can drop it", c.Family, c.Table, c.Name, c.Hook, c.Prio), nil
		}
	}
	return true, "", nil
}

// Every combination the other tests build, with a spread of guest addresses: the compiled policy answers what the
// one-call evaluator answered, the why included.
func policyCorpus() [][]byte {
	parts := []string{hostInputHead, hostInputDrop, hostInputCacheRule, guestInHead, guestInExtra, guestInDrop, guestInAudit, buildIn, ipFilter, vsockRPC}
	var out [][]byte
	for mask := 0; mask < 1<<len(parts); mask += 13 {
		var use []string
		for i, p := range parts {
			if mask&(1<<i) != 0 {
				use = append(use, p)
			}
		}
		out = append(out, ruleset(use...))
	}
	return out
}

func probesFor() []Probe {
	var ps []Probe
	for _, src := range []string{"10.42.0.2", "10.42.11.51", "10.42.200.9", "10.43.0.5", "192.168.1.1"} {
		for _, iface := range []string{probe.Iface, "eth0"} {
			p := probe
			p.Src, p.Iface = netip.MustParseAddr(src), iface
			ps = append(ps, p)
		}
	}
	return ps
}

func TestCompiledPolicyAnswersLikeTheOneCallEvaluator(t *testing.T) {
	n := 0
	for _, rs := range policyCorpus() {
		pol, cerr := Compile(rs)
		for _, p := range probesFor() {
			wantOK, wantWhy, wantErr := legacyFirewallAdmits(rs, p)
			gotOK, gotWhy, gotErr := FirewallAdmits(rs, p)
			if gotOK != wantOK || gotWhy != wantWhy || (gotErr == nil) != (wantErr == nil) {
				t.Fatalf("FirewallAdmits %+v: got (%v, %q, %v), want (%v, %q, %v)", p, gotOK, gotWhy, gotErr, wantOK, wantWhy, wantErr)
			}
			if (cerr == nil) != (wantErr == nil) {
				t.Fatalf("Compile err %v, one-call err %v", cerr, wantErr)
			}
			if cerr == nil {
				if ok, why := pol.Admits(p); ok != wantOK || why != wantWhy {
					t.Fatalf("Admits %+v: got (%v, %q), want (%v, %q)", p, ok, why, wantOK, wantWhy)
				}
			}
			n++
		}
	}
	if n < 100 {
		t.Fatalf("only %d comparisons", n)
	}
	for _, raw := range []string{"", "{}", `{"nftables":`, `{"nftables":[{"chain":5}]}`, `{"nftables":[{"rule":"x"}]}`} {
		if _, err := Compile([]byte(raw)); err == nil {
			t.Errorf("Compile(%q): no error", raw)
		}
	}
}

// One Policy serves concurrent probes (a burst of VM starts): every answer is the serial one (run with -race).
func TestCompiledPolicyServesConcurrentProbes(t *testing.T) {
	rs := ruleset(hostInputHead, guestInHead, guestInExtra, ipFilter)
	pol, err := Compile(rs)
	if err != nil {
		t.Fatal(err)
	}
	ps := probesFor()
	want := make([]string, len(ps))
	for i, p := range ps {
		ok, why := pol.Admits(p)
		want[i] = fmt.Sprint(ok, why)
	}
	var wg sync.WaitGroup
	errs := make(chan string, 64*len(ps))
	for g := 0; g < 64; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i, p := range ps {
				if ok, why := pol.Admits(p); fmt.Sprint(ok, why) != want[i] {
					errs <- fmt.Sprintf("%+v: %v %q, want %s", p, ok, why, want[i])
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
}
