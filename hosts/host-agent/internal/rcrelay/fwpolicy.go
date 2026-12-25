package rcrelay

// The relay is a second path from a guest to the host's runner cache. The first
// path, the bridge, passes the host's ingress, prerouting and input hooks:
// every base chain on them (pt_guest_in, the host's own inet platinum_filter
// input from 01-bootstrap.sh, an operator's ip filter INPUT, iptables-nft's raw
// and mangle PREROUTING, a netdev ingress chain on the bridge, ...) sees the
// guest's connection and any one of them can drop it. The relay never crosses that
// hook (vsock to a unix socket), so it must ask the same question itself: would
// the host's firewall admit this guest's new TCP connection to the cache on the
// bridge? If it would not, the installation denies the cache to guests, and the
// relay must deny it too.
//
// FirewallAdmits answers from the output of `nft -j list ruleset`, for one
// probe packet. It is deliberately conservative: an expression it cannot
// evaluate makes a rule "may match", a rule that may match and drops makes the
// answer no, and a rule that may match and accepts is not trusted to accept.
// A mark a rule on the path may set (meta mark, ct mark) is unknown from then
// on. So it can deny a relay the bridge would have allowed (the job then uses
// the bridge, as before the relay existed), but not the reverse, within what it
// reads. It does not read the bridge family (pt_l2_v1's anti-spoofing sees the
// guest's frames there, and drops only forged sources, which a relay, bound to
// the VM, never carries), the parameters of iptables-nft xt statements (an xt
// match may match; an xt CONNMARK or MARK target makes the meta mark unknown,
// but an xt CONNMARK that sets the ct mark is not visible in the ruleset), or
// where a DNAT on prerouting sends the connection.

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"sort"
	"strconv"
	"strings"
)

// Probe is the packet that opens a guest's connection to the cache on the
// bridge: a new IPv4 TCP connection from the guest's address to the cache's
// address and port, arriving on the bridge.
type Probe struct {
	Iface string     // the bridge, "pt-br0"
	Src   netip.Addr // the guest's address
	Dst   netip.Addr // the cache's bridge address, 10.42.0.1
	DPort int        // the cache's port, 7470 by default
}

// FirewallAdmits reports whether every IPv4 base chain the probe crosses in
// ruleset (nft -j list ruleset) admits p: ip and inet chains on the prerouting
// and input hooks, and netdev and inet chains on the ingress hook of p.Iface. When it does not, why names a chain
// that can drop it. An unreadable ruleset is an error (callers deny).
func FirewallAdmits(ruleset []byte, p Probe) (ok bool, why string, err error) {
	pol, err := Compile(ruleset)
	if err != nil {
		return false, "", err
	}
	ok, why = pol.Admits(p)
	return ok, why, nil
}

// Policy is a ruleset read once (Compile), for any number of probes. Admits
// reads it and never changes it, so one Policy serves concurrent probes: a
// host's VM starts no longer parse the whole `nft -j list ruleset` each.
type Policy struct {
	// Every chain of the ruleset in the packet's order (ingress, prerouting,
	// input, each by priority; document order among equals). Admits keeps the
	// base chains its probe's interface crosses.
	ordered []fwChain
	rules   map[chainKey][][]json.RawMessage
	chains  map[chainKey]bool
}

// Compile reads ruleset (nft -j list ruleset) for Admits. An unreadable
// ruleset is an error (callers deny).
func Compile(ruleset []byte) (*Policy, error) {
	var doc struct {
		Nftables []map[string]json.RawMessage `json:"nftables"`
	}
	if err := json.Unmarshal(ruleset, &doc); err != nil {
		return nil, fmt.Errorf("nft ruleset: %w", err)
	}
	if doc.Nftables == nil {
		return nil, fmt.Errorf("nft ruleset: no nftables array")
	}
	pol := &Policy{rules: map[chainKey][][]json.RawMessage{}, chains: map[chainKey]bool{}}
	for _, o := range doc.Nftables {
		if raw, ok := o["chain"]; ok {
			var c fwChain
			if err := json.Unmarshal(raw, &c); err != nil {
				return nil, fmt.Errorf("nft chain: %w", err)
			}
			pol.chains[c.key()] = true
			pol.ordered = append(pol.ordered, c)
		}
		if raw, ok := o["rule"]; ok {
			var r struct {
				Family string            `json:"family"`
				Table  string            `json:"table"`
				Chain  string            `json:"chain"`
				Expr   []json.RawMessage `json:"expr"`
			}
			if err := json.Unmarshal(raw, &r); err != nil {
				return nil, fmt.Errorf("nft rule: %w", err)
			}
			k := chainKey{r.Family, r.Table, r.Chain}
			pol.rules[k] = append(pol.rules[k], r.Expr)
		}
	}
	// The packet's order: ingress, prerouting, input, each by priority. A
	// stable sort of every chain, then the filter in Admits, keeps the same
	// order as sorting only the chains the probe crosses.
	sort.SliceStable(pol.ordered, func(i, j int) bool {
		if a, b := hookRank[pol.ordered[i].Hook], hookRank[pol.ordered[j].Hook]; a != b {
			return a < b
		}
		return pol.ordered[i].Prio < pol.ordered[j].Prio
	})
	return pol, nil
}

// Admits reports whether every IPv4 base chain p crosses admits it (see
// FirewallAdmits); when it does not, why names a chain that can drop it.
func (pol *Policy) Admits(p Probe) (ok bool, why string) {
	ev := &fwEval{p: p, rules: pol.rules, chains: pol.chains}
	for _, c := range pol.ordered {
		if !c.sees(p.Iface) {
			continue
		}
		// Marks set on the way are unknown to the chains after (ev carries them).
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
			return false, fmt.Sprintf("%s %s %s (hook %s, priority %d) can drop it", c.Family, c.Table, c.Name, c.Hook, c.Prio)
		}
	}
	return true, ""
}

type chainKey struct{ family, table, name string }

type fwChain struct {
	Family string          `json:"family"`
	Table  string          `json:"table"`
	Name   string          `json:"name"`
	Hook   string          `json:"hook"`
	Prio   int             `json:"prio"`
	Policy string          `json:"policy"`
	Dev    json.RawMessage `json:"dev"` // ingress: a device or a list of them
}

func (c fwChain) key() chainKey { return chainKey{c.Family, c.Table, c.Name} }

var hookRank = map[string]int{"ingress": 0, "prerouting": 1, "input": 2}

// sees: is c a base chain an IPv4 packet arriving on iface for this host
// crosses?
func (c fwChain) sees(iface string) bool {
	switch c.Hook {
	case "prerouting", "input":
		return c.Family == "ip" || c.Family == "inet"
	case "ingress":
		if c.Family != "netdev" && c.Family != "inet" {
			return false
		}
		var one string
		if json.Unmarshal(c.Dev, &one) == nil {
			return one == iface
		}
		var list []string
		if json.Unmarshal(c.Dev, &list) != nil {
			return true // a device spelling not modelled: assume ours
		}
		for _, d := range list {
			if d == iface {
				return true
			}
		}
	}
	return false
}

// outcome is the set of ways a chain can end for the probe.
type outcome uint8

const (
	outAccept outcome = 1 << iota
	outDrop
	outReturn // fell off the end, or return: the caller continues
)

// tri is a three-valued match result.
type tri uint8

const (
	no tri = iota
	maybe
	yes
)

// maxJumpDepth is nft's own jump-stack limit; deeper is treated as a drop.
const maxJumpDepth = 16

type fwEval struct {
	p      Probe
	rules  map[chainKey][][]json.RawMessage
	chains map[chainKey]bool
	// A rule on the path may have set the mark: no longer known to be 0.
	metaMarkSet, ctMarkSet bool
}

func (e *fwEval) chain(k chainKey, depth int) outcome {
	if depth > maxJumpDepth || !e.chains[k] {
		return outDrop
	}
	return e.from(k, e.rules[k], 0, depth)
}

// from evaluates rules[i:] of chain k.
func (e *fwEval) from(k chainKey, rules [][]json.RawMessage, i, depth int) outcome {
	if i >= len(rules) {
		return outReturn
	}
	var restDone bool
	var restOut outcome
	rest := func() outcome {
		if !restDone {
			restOut, restDone = e.from(k, rules, i+1, depth), true
		}
		return restOut
	}
	cond := yes
	for _, raw := range rules[i] {
		var st map[string]json.RawMessage
		if json.Unmarshal(raw, &st) != nil || len(st) != 1 {
			cond = maybe
			continue
		}
		for name, v := range st {
			var verdict func() outcome
			switch name {
			case "match":
				switch e.match(v) {
				case no:
					return rest()
				case maybe:
					cond = maybe
				}
			case "accept":
				verdict = func() outcome { return outAccept }
			case "drop", "reject", "queue":
				verdict = func() outcome { return outDrop }
			case "continue":
				verdict = rest
			case "return":
				verdict = func() outcome { return outReturn }
			case "jump", "goto":
				var t struct {
					Target string `json:"target"`
				}
				_ = json.Unmarshal(v, &t)
				tk := chainKey{k.family, k.table, t.Target}
				isJump := name == "jump"
				verdict = func() outcome {
					out := e.chain(tk, depth+1)
					if isJump && out&outReturn != 0 {
						// A jump that returns continues here.
						return (out &^ outReturn) | rest()
					}
					return out
				}
			case "vmap":
				// A verdict map: any verdict, including drop.
				verdict = func() outcome { return outAccept | outDrop | rest() }
			case "xt":
				var x struct {
					Type string `json:"type"`
					Name string `json:"name"`
				}
				_ = json.Unmarshal(v, &x)
				if x.Type == "target" {
					switch strings.ToUpper(x.Name) {
					case "DROP", "REJECT":
						verdict = func() outcome { return outDrop }
					case "MARK", "CONNMARK":
						// CONNMARK --restore-mark sets the meta mark.
						e.metaMarkSet = true
					}
				} else {
					cond = maybe
				}
			case "mangle":
				var mg struct {
					Key map[string]struct {
						Key string `json:"key"`
					} `json:"key"`
				}
				_ = json.Unmarshal(v, &mg)
				if mg.Key["meta"].Key == "mark" {
					e.metaMarkSet = true
				}
				if mg.Key["ct"].Key == "mark" {
					e.ctMarkSet = true
				}
			case "limit", "quota", "meter", "set", "map", "synproxy":
				// Conditions or stateful statements this evaluator does not model.
				cond = maybe
			default:
				// Non-terminal statements: counter, log, mangle, notrack, nat ...
			}
			if verdict != nil {
				if cond == yes {
					return verdict()
				}
				return verdict() | rest()
			}
		}
	}
	return rest()
}

// match evaluates one {"op","left","right"} match against the probe.
func (e *fwEval) match(raw json.RawMessage) tri {
	var m struct {
		Op    string          `json:"op"`
		Left  json.RawMessage `json:"left"`
		Right json.RawMessage `json:"right"`
	}
	if json.Unmarshal(raw, &m) != nil {
		return maybe
	}
	lv, absent := e.value(m.Left)
	if absent {
		// A header the probe does not carry (udp, ip6, icmp ...): nft adds an
		// implicit protocol dependency, so the rule cannot match, whatever op.
		return no
	}
	if lv == nil {
		return maybe
	}
	var right any
	if json.Unmarshal(m.Right, &right) != nil {
		return maybe
	}
	switch m.Op {
	case "==", "in":
		return lv.in(right)
	case "!=":
		return not(lv.in(right))
	case "<", ">", "<=", ">=":
		return lv.cmp(m.Op, right)
	}
	return maybe
}

func not(t tri) tri {
	switch t {
	case yes:
		return no
	case no:
		return yes
	}
	return maybe
}

// fwValue is a known value of the probe: a string (with numeric aliases), a
// number, an address, or a flag set.
type fwValue struct {
	str   []string // accepted spellings, e.g. "tcp"
	num   []float64
	addr  netip.Addr
	flags []string // ct state / ct status: the set flags; "in" tests any
	iface bool     // str is an interface name: the right side may be a wildcard
	isNum bool
}

// value maps a left-hand expression to the probe's value. nil means unknown
// (may match); absent means the probe has no such header.
func (e *fwEval) value(raw json.RawMessage) (v *fwValue, absent bool) {
	var x map[string]json.RawMessage
	if json.Unmarshal(raw, &x) != nil || len(x) != 1 {
		return nil, false
	}
	for kind, body := range x {
		switch kind {
		case "meta":
			var m struct {
				Key string `json:"key"`
			}
			_ = json.Unmarshal(body, &m)
			switch m.Key {
			case "iifname", "iif":
				return &fwValue{str: []string{e.p.Iface}, iface: true}, false
			case "l4proto":
				return &fwValue{str: []string{"tcp"}, num: []float64{6}}, false
			case "nfproto":
				return &fwValue{str: []string{"ipv4"}, num: []float64{2}}, false
			case "protocol":
				return &fwValue{str: []string{"ip"}, num: []float64{0x0800}}, false
			case "mark":
				if e.metaMarkSet {
					return nil, false
				}
				return &fwValue{num: []float64{0}, isNum: true}, false
			}
		case "payload":
			var p struct {
				Protocol string `json:"protocol"`
				Field    string `json:"field"`
			}
			_ = json.Unmarshal(body, &p)
			switch p.Protocol {
			case "ip":
				switch p.Field {
				case "saddr":
					return &fwValue{addr: e.p.Src}, false
				case "daddr":
					return &fwValue{addr: e.p.Dst}, false
				case "protocol":
					return &fwValue{str: []string{"tcp"}, num: []float64{6}}, false
				case "version":
					return &fwValue{num: []float64{4}, isNum: true}, false
				}
			case "tcp", "th":
				if p.Field == "dport" {
					return &fwValue{num: []float64{float64(e.p.DPort)}, isNum: true}, false
				}
			case "ip6", "udp", "udplite", "icmp", "icmpv6", "sctp", "dccp", "igmp", "esp", "ah", "comp", "arp":
				return nil, true
			}
		case "ct":
			var c struct {
				Key string `json:"key"`
			}
			_ = json.Unmarshal(body, &c)
			switch c.Key {
			case "state":
				return &fwValue{flags: []string{"new"}}, false
			case "status":
				return &fwValue{flags: []string{}}, false
			case "mark":
				if e.ctMarkSet {
					return nil, false
				}
				return &fwValue{num: []float64{0}, isNum: true}, false
			case "direction":
				return &fwValue{str: []string{"original"}, num: []float64{0}}, false
			}
		case "&":
			// A bitmask over a known number, e.g. ct mark & 0x10000000.
			var ops []json.RawMessage
			if json.Unmarshal(body, &ops) != nil || len(ops) != 2 {
				return nil, false
			}
			l, abs := e.value(ops[0])
			if abs {
				return nil, true
			}
			var mask float64
			if l == nil || !l.isNum || len(l.num) != 1 || json.Unmarshal(ops[1], &mask) != nil {
				return nil, false
			}
			return &fwValue{num: []float64{float64(uint64(l.num[0]) & uint64(mask))}, isNum: true}, false
		}
	}
	return nil, false
}

// in: does the value equal the right side, or any element of a set, range or
// prefix on it.
func (v *fwValue) in(right any) tri {
	switch r := right.(type) {
	case map[string]any:
		if s, ok := r["set"]; ok {
			return v.in(s)
		}
		if el, ok := r["elem"].(map[string]any); ok {
			return v.in(el["val"])
		}
		if rg, ok := r["range"].([]any); ok && len(rg) == 2 {
			return v.inRange(rg[0], rg[1])
		}
		if pf, ok := r["prefix"].(map[string]any); ok {
			a, _ := pf["addr"].(string)
			l, _ := pf["len"].(float64)
			return v.inPrefix(a, int(l))
		}
		return maybe
	case []any:
		// A set, or a list of flags.
		out := no
		for _, el := range r {
			switch v.in(el) {
			case yes:
				return yes
			case maybe:
				out = maybe
			}
		}
		return out
	case string:
		if strings.HasPrefix(r, "@") || strings.HasPrefix(r, "$") {
			return maybe // a named set or variable: not modelled
		}
		return v.eqString(r)
	case float64:
		return v.eqNum(r)
	}
	return maybe
}

func (v *fwValue) eqString(s string) tri {
	if v.flags != nil {
		for _, f := range v.flags {
			if f == s {
				return yes
			}
		}
		return no
	}
	if v.addr.IsValid() {
		a, err := netip.ParseAddr(s)
		if err != nil {
			if p, perr := netip.ParsePrefix(s); perr == nil {
				return boolTri(p.Contains(v.addr))
			}
			return maybe
		}
		return boolTri(a == v.addr)
	}
	if v.iface {
		if strings.HasSuffix(s, "*") {
			return boolTri(strings.HasPrefix(v.str[0], strings.TrimSuffix(s, "*")))
		}
		return boolTri(v.str[0] == s)
	}
	for _, x := range v.str {
		if x == s {
			return yes
		}
	}
	if n, err := strconv.ParseFloat(s, 64); err == nil {
		return v.eqNum(n)
	}
	if len(v.str) > 0 {
		// A symbolic value (protocol, family, direction) other than ours.
		return no
	}
	// A name for a number (a service such as "ssh") this evaluator does not
	// resolve.
	return maybe
}

func (v *fwValue) eqNum(n float64) tri {
	if v.flags != nil || v.addr.IsValid() || v.iface {
		return maybe
	}
	for _, x := range v.num {
		if x == n {
			return yes
		}
	}
	if len(v.num) > 0 {
		return no
	}
	return maybe
}

func (v *fwValue) inRange(lo, hi any) tri {
	if v.addr.IsValid() {
		ls, _ := lo.(string)
		hs, _ := hi.(string)
		a, e1 := netip.ParseAddr(ls)
		b, e2 := netip.ParseAddr(hs)
		if e1 != nil || e2 != nil {
			return maybe
		}
		return boolTri(a.Compare(v.addr) <= 0 && v.addr.Compare(b) <= 0)
	}
	a, ok1 := lo.(float64)
	b, ok2 := hi.(float64)
	if !ok1 || !ok2 || !v.isNum || len(v.num) != 1 {
		return maybe
	}
	return boolTri(a <= v.num[0] && v.num[0] <= b)
}

func (v *fwValue) inPrefix(addr string, bits int) tri {
	if !v.addr.IsValid() {
		return maybe
	}
	a, err := netip.ParseAddr(addr)
	if err != nil {
		return maybe
	}
	p, err := a.Prefix(bits)
	if err != nil {
		return maybe
	}
	return boolTri(p.Contains(v.addr))
}

func (v *fwValue) cmp(op string, right any) tri {
	r, ok := right.(float64)
	if !ok || !v.isNum || len(v.num) != 1 {
		return maybe
	}
	x := v.num[0]
	switch op {
	case "<":
		return boolTri(x < r)
	case ">":
		return boolTri(x > r)
	case "<=":
		return boolTri(x <= r)
	case ">=":
		return boolTri(x >= r)
	}
	return maybe
}

func boolTri(b bool) tri {
	if b {
		return yes
	}
	return no
}
