package main

// Per-sandbox egress flow sampler: which internet destinations (address,
// protocol, port) a runner VM opened connections to, for the control plane's
// mining-pool check (apps/api/src/runners/egressFlows.ts -> onEgressSample).
// Byte counts stay with the egress meter (netmeter.go); this is the same
// table, the same identity and the same 30 s report tick, with two sets and
// one chain added.
//
// WHAT IS RECORDED: one element per (guest address, destination address,
// protocol, destination port) for every NEW tcp/udp connection a guest starts
// towards a public address, in the dynamic sets @fl4/@fl6 (timeout 2 min,
// refreshed by each new connection to the same destination). Payloads, DNS
// names and byte counts are not.
//
// WHERE: chain ptm_flow in inet pt_meter, hook prerouting, priority -150
// (after conntrack at -200, so `ct state new` works; before the redirect to
// the egress proxy at dstnat -100 and before every forward filter). A
// connection the sandbox's policy then drops (a runner VM's pool deny list)
// or the proxy then carries is still recorded with its original destination:
// an attempt to reach a pool is the signal.
//
// WHOSE: only runner VMs' flows leave the host. A sandbox starts recorded; on
// the next tick the agent asks the control plane which of its sandboxes are
// runner VMs. For the rest, the guest's addresses go into @fx4/@fx6 and the
// kernel stops recording them; what it held for them expires unsent. A
// binding's addresses leave @fx4/@fx6 when it is released, so the next guest
// on the address is recorded again. Flows are attributed through the meter's
// address -> binding map; an element older than its address's binding (the
// address was recycled within the 2 min timeout) is dropped.
//
// COST: the rule is evaluated per packet arriving from pt-br0, but stops at
// `ct state new` for every packet of an established connection; per new
// connection it is one hash-set update. The sets are bounded (65536
// elements; a full set records nothing more, never drops traffic). In user
// space: no extra nft call per tick (the meter's listing carries the sets),
// one POST per tick while there is something to ask or send.
//
// Every failure here is logged and swallowed, like the meter's.

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/netip"
	"sort"
	"strings"
	"time"
)

const (
	flowChain     = "ptm_flow"
	flowPrio      = -150
	flowRuleV4    = "ptm-flow4-v1"
	flowRuleV6    = "ptm-flow6-v1"
	flowTimeout   = "2m"
	flowSetSize   = 65536
	flowResendAge = 10 * time.Minute // a destination is reported again after this
	flowAskMax    = 500              // sandboxes classified per tick
	flowPerSbxMax = 500              // flows per sandbox per tick
	flowBatchMax  = 5000             // flows per tick
)

// meterFlow is one element of @fl4/@fl6.
type meterFlow struct {
	src, dst, proto string
	port            int
	age             time.Duration // since the last new connection it recorded
}

func flowRules() [][2]string {
	return [][2]string{
		{flowRuleV4, fmt.Sprintf(`iifname "%s" ct state new ip saddr != @fx4 ip daddr != @int4 meta l4proto { tcp, udp } update @fl4 { ip saddr . ip daddr . meta l4proto . th dport }`, bridgeName)},
		{flowRuleV6, fmt.Sprintf(`iifname "%s" ct state new ip6 saddr != @fx6 ip6 daddr != @int6 meta l4proto { tcp, udp } update @fl6 { ip6 saddr . ip6 daddr . meta l4proto . th dport }`, bridgeName)},
	}
}

// flowHealScript brings the sampler's sets and chain to shape, or "". Run
// after the meter's own repair (int4/int6 exist by then), as its own
// transaction.
func flowHealScript(st *meterState) string {
	if st == nil {
		return ""
	}
	var b strings.Builder
	t := "inet " + meterTable
	for _, s := range []struct{ name, typ string }{{"fl4", "ipv4_addr . ipv4_addr"}, {"fl6", "ipv6_addr . ipv6_addr"}} {
		if !st.sets[s.name] {
			fmt.Fprintf(&b, "add set %s %s { type %s . inet_proto . inet_service; flags dynamic,timeout; timeout %s; size %d; }\n", t, s.name, s.typ, flowTimeout, flowSetSize)
		}
	}
	for _, s := range []struct{ name, typ string }{{"fx4", "ipv4_addr"}, {"fx6", "ipv6_addr"}} {
		if !st.sets[s.name] {
			fmt.Fprintf(&b, "add set %s %s { type %s; }\n", t, s.name, s.typ)
		}
	}
	spec, exists := st.chains[flowChain]
	specOK := exists && spec.base && spec.typ == "filter" && spec.hook == "prerouting" && spec.prio == flowPrio
	var want []string
	for _, r := range flowRules() {
		want = append(want, r[0])
	}
	if !specOK || !equalStrings(st.rules[flowChain], want) {
		if exists {
			fmt.Fprintf(&b, "flush chain %s %s\n", t, flowChain)
		}
		if exists && !specOK {
			fmt.Fprintf(&b, "delete chain %s %s\n", t, flowChain)
		}
		if !specOK {
			fmt.Fprintf(&b, "add chain %s %s { type filter hook prerouting priority %d; policy accept; }\n", t, flowChain, flowPrio)
		}
		for _, r := range flowRules() {
			fmt.Fprintf(&b, "add rule %s %s %s comment \"%s\"\n", t, flowChain, r[1], r[0])
		}
	}
	return b.String()
}

// parseFlowSet reads the elements of one of the sampler's sets from nft's
// JSON (`{"elem": {"val": {"concat": [src, dst, "tcp", 3333]}, "expires": 97}}`
// under a set whose "timeout" is 120; @fx4/@fx6 elements are plain strings).
func parseFlowSet(name string, raw json.RawMessage, st *meterState) {
	switch name {
	case "fx4", "fx6":
		var s struct {
			Elem []json.RawMessage `json:"elem"`
		}
		if json.Unmarshal(raw, &s) != nil {
			return
		}
		for _, e := range s.Elem {
			var ip string
			if json.Unmarshal(e, &ip) == nil && canonIP(ip) != "" {
				st.quiet[canonIP(ip)] = true
			}
		}
	case "fl4", "fl6":
		var s struct {
			Timeout int64             `json:"timeout"`
			Elem    []json.RawMessage `json:"elem"`
		}
		if json.Unmarshal(raw, &s) != nil {
			return
		}
		for _, e := range s.Elem {
			var w struct {
				Elem struct {
					Val struct {
						Concat []json.RawMessage `json:"concat"`
					} `json:"val"`
					Expires int64 `json:"expires"`
				} `json:"elem"`
			}
			if json.Unmarshal(e, &w) != nil || len(w.Elem.Val.Concat) != 4 {
				continue
			}
			var f meterFlow
			var port json.Number
			if json.Unmarshal(w.Elem.Val.Concat[0], &f.src) != nil || json.Unmarshal(w.Elem.Val.Concat[1], &f.dst) != nil ||
				json.Unmarshal(w.Elem.Val.Concat[3], &port) != nil {
				continue
			}
			f.src, f.dst, f.proto = canonIP(f.src), canonIP(f.dst), flowProto(w.Elem.Val.Concat[2])
			p, err := port.Int64()
			if err != nil || p < 0 || p > 65535 || f.proto == "" || f.src == "" || f.dst == "" {
				continue
			}
			f.port = int(p)
			if s.Timeout > 0 && w.Elem.Expires >= 0 && w.Elem.Expires <= s.Timeout {
				f.age = time.Duration(s.Timeout-w.Elem.Expires) * time.Second
			}
			st.flows = append(st.flows, f)
		}
	}
}

// canonIP is an address in one spelling (nft's and l2iso's IPv6 forms may
// differ), or "" for anything that is not one.
func canonIP(s string) string {
	a, err := netip.ParseAddr(strings.TrimSpace(s))
	if err != nil {
		return ""
	}
	return a.Unmap().String()
}

// flowProto is "tcp" or "udp", whether nft printed the name or the number.
func flowProto(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if s == "tcp" || s == "udp" {
			return s
		}
		return ""
	}
	var n int
	if json.Unmarshal(raw, &n) == nil {
		switch n {
		case 6:
			return "tcp"
		case 17:
			return "udp"
		}
	}
	return ""
}

// flowUnquietDels is the meter's release half: a quiet binding's addresses
// leave the skip sets in the same transaction as its map elements. Caller
// holds meter.
func flowUnquietDels(b *meterBinding) []string {
	if !b.quiet {
		return nil
	}
	var out []string
	for _, a := range []struct{ set, ip string }{{"fx4", b.ip4}, {"fx6", b.ip6}} {
		if a.ip != "" {
			out = append(out, fmt.Sprintf("delete element inet %s %s { %s }", meterTable, a.set, a.ip))
		}
	}
	return out
}

// ─────────────────────────── reporter ───────────────────────────

type flowWire struct {
	SandboxID string `json:"sandboxId"`
	IP        string `json:"ip"`
	Port      int    `json:"port"`
	Proto     string `json:"proto"`
}

type flowKey struct {
	sandboxID, dst, proto string
	port                  int
}

var (
	// Reporter goroutine only. flowRunner: the control plane's answer per
	// sandbox (true: a runner VM); a sandbox not in it is asked.
	flowRunner      = map[string]bool{}
	flowSent        = map[flowKey]time.Time{}
	flowPostFailing bool
)

type flowOwner struct {
	sandboxID string
	boundAt   time.Time
}

// flowPlan is one tick's request, from a listing and the bindings: the
// sandboxes to classify, and the runner VMs' flows not reported lately.
func flowPlan(st *meterState, owners map[string]flowOwner, bound []string, runner map[string]bool, sent map[flowKey]time.Time, now time.Time) (ask []string, flows []flowWire) {
	for _, id := range bound {
		if _, known := runner[id]; !known && len(ask) < flowAskMax {
			ask = append(ask, id)
		}
	}
	per := map[string]int{}
	fs := append([]meterFlow(nil), st.flows...)
	sort.Slice(fs, func(i, j int) bool { return fs[i].age < fs[j].age })
	for _, f := range fs {
		o, ok := owners[f.src]
		if !ok || !runner[o.sandboxID] {
			continue
		}
		// Recorded before this binding: the address's previous guest. (nft
		// counts expiry in whole seconds; a second of slack.)
		if !o.boundAt.IsZero() && f.age > now.Sub(o.boundAt)+time.Second {
			continue
		}
		k := flowKey{o.sandboxID, f.dst, f.proto, f.port}
		if at, ok := sent[k]; ok && now.Sub(at) < flowResendAge {
			continue
		}
		if per[o.sandboxID] >= flowPerSbxMax || len(flows) >= flowBatchMax {
			continue
		}
		per[o.sandboxID]++
		flows = append(flows, flowWire{SandboxID: o.sandboxID, IP: f.dst, Port: f.port, Proto: f.proto})
	}
	sort.Strings(ask)
	return ask, flows
}

// flowReportOnce asks about new sandboxes, sends the runner VMs' new flows,
// and quiets the sandboxes that are not runner VMs. st is the meter's listing
// of this tick (nil: nothing to do).
func flowReportOnce(st *meterState, now time.Time) {
	if hostID == "" || st == nil {
		return
	}
	meter.Lock()
	owners := map[string]flowOwner{}
	live := map[string]bool{}
	var bound []string
	for _, b := range meter.byTap {
		o := flowOwner{sandboxID: b.sandboxID, boundAt: b.boundAt}
		for _, ip := range []string{canonIP(b.ip4), canonIP(b.ip6)} {
			if ip != "" {
				owners[ip] = o
			}
		}
		if !live[b.sandboxID] {
			live[b.sandboxID] = true
			bound = append(bound, b.sandboxID)
		}
	}
	meter.Unlock()
	sort.Strings(bound)
	for id := range flowRunner {
		if !live[id] {
			delete(flowRunner, id)
		}
	}
	for k, at := range flowSent {
		if now.Sub(at) >= flowResendAge || !live[k.sandboxID] {
			delete(flowSent, k)
		}
	}

	ask, flows := flowPlan(st, owners, bound, flowRunner, flowSent, now)
	if len(ask) > 0 || len(flows) > 0 {
		var resp struct {
			Runners []string `json:"runners"`
		}
		status, err := cpPostStatus(fmt.Sprintf("/internal/hosts/%s/egress-flows", hostID), map[string]any{"ask": ask, "flows": flows}, &resp, 20*time.Second)
		if err != nil {
			if !flowPostFailing {
				flowPostFailing = true
				hint := ""
				if status == http.StatusNotFound || status == http.StatusForbidden {
					hint = " (control plane without the egress-flows route?)"
				}
				log.Printf("[netflows] WARN report failed%s: %v", hint, err)
			}
			return
		}
		if flowPostFailing {
			flowPostFailing = false
			log.Printf("[netflows] report recovered")
		}
		for _, f := range flows {
			flowSent[flowKey{f.SandboxID, f.IP, f.Proto, f.Port}] = now
		}
		runners := map[string]bool{}
		for _, id := range resp.Runners {
			runners[id] = true
		}
		for _, id := range ask {
			flowRunner[id] = runners[id]
		}
	}
	flowQuiet(st)
}

// flowQuiet makes the skip sets match the answers: every address of a
// sandbox the control plane says is not a runner VM is in them, and no
// address of a runner VM, or of no binding at all, is. An address whose
// sandbox is still unanswered is left as it is (after a restart it is asked
// again before anything is undone).
func flowQuiet(st *meterState) {
	meter.Lock()
	defer meter.Unlock()
	want := map[string]string{} // address -> set, for the quiet bindings
	keep := map[string]bool{}   // addresses of unanswered bindings
	for _, b := range meter.byTap {
		runner, known := flowRunner[b.sandboxID]
		for _, a := range []struct{ set, ip string }{{"fx4", canonIP(b.ip4)}, {"fx6", canonIP(b.ip6)}} {
			if a.ip == "" {
				continue
			}
			switch {
			case !known:
				keep[a.ip] = true
			case !runner:
				want[a.ip] = a.set
			}
		}
		if known && !runner {
			b.quiet = true
		} else if known {
			b.quiet = false
		}
	}
	var script []string
	for ip, set := range want {
		if !st.quiet[ip] {
			script = append(script, fmt.Sprintf("add element inet %s %s { %s }", meterTable, set, ip))
		}
	}
	for ip := range st.quiet {
		if _, ok := want[ip]; !ok && !keep[ip] {
			set := "fx4"
			if strings.Contains(ip, ":") {
				set = "fx6"
			}
			script = append(script, fmt.Sprintf("delete element inet %s %s { %s }", meterTable, set, ip))
		}
	}
	if len(script) == 0 {
		return
	}
	sort.Strings(script)
	if out, err := meterNft(strings.Join(script, "\n")+"\n", "-f", "-"); err != nil {
		// One stale element fails the batch: apply them one by one.
		for _, s := range script {
			meterNft("", strings.Fields(s)...)
		}
		log.Printf("[netflows] WARN skip-set batch: %v: %s; applied singly", err, strings.TrimSpace(string(out)))
	}
}
