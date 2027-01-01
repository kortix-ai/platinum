package main

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

func setFloodEnv(t *testing.T, kv map[string]string) {
	t.Helper()
	for _, k := range []string{envFloodNewConn, envFloodSyn, envFloodUDP, envFloodICMP, envFloodOther, envFloodMode} {
		t.Setenv(k, kv[k])
	}
}

func TestFloodLimitsOffByDefault(t *testing.T) {
	setFloodEnv(t, nil)
	l := floodLimitsFromEnv()
	if l.enabled() {
		t.Fatalf("unset flags must be off, got %+v", l)
	}
	if r := floodRules(l); r != nil {
		t.Fatalf("off must emit no rules, got %v", r)
	}
	if s := floodNftScript(l); s != "" {
		t.Fatalf("off must emit no script, got %q", s)
	}
}

func TestFloodLimitsBadValuesAreOff(t *testing.T) {
	setFloodEnv(t, map[string]string{envFloodUDP: "lots", envFloodSyn: "-5", envFloodICMP: "999999999999", envFloodNewConn: "0", envFloodOther: "1e3"})
	if l := floodLimitsFromEnv(); l.enabled() {
		t.Fatalf("invalid values must be off, got %+v", l)
	}
}

func TestFloodMode(t *testing.T) {
	for in, want := range map[string]string{"": floodModeDrop, "drop": floodModeDrop, " DROP ": floodModeDrop, "counter": floodModeCounter, "count": floodModeCounter, "rejcet": floodModeCounter} {
		setFloodEnv(t, map[string]string{envFloodUDP: "100", envFloodMode: in})
		if got := floodLimitsFromEnv().Mode; got != want {
			t.Errorf("mode %q: got %q want %q", in, got, want)
		}
	}
}

func TestFloodRulesDrop(t *testing.T) {
	l := floodLimits{NewConnPS: 200, SynPS: 300, UDPPPS: 10000, ICMPPPS: 50, Mode: floodModeDrop}
	rules := floodRules(l)
	if len(rules) != 8 {
		t.Fatalf("want 8 rules (4 kinds x 2 families), got %d", len(rules))
	}
	want := []string{
		"ptf-nc4-200-d-v2", "ptf-syn4-300-d-v2", "ptf-udp4-10000-d-v2", "ptf-icmp4-50-d-v2",
		"ptf-nc6-200-d-v2", "ptf-syn6-300-d-v2", "ptf-udp6-10000-d-v2", "ptf-icmp6-50-d-v2",
	}
	for i, r := range rules {
		if r.comment != want[i] {
			t.Errorf("rule %d comment %q want %q", i, r.comment, want[i])
		}
		if !strings.HasPrefix(r.body, `iifname "pt-br0" `) {
			t.Errorf("rule %d must match only guest traffic: %s", i, r.body)
		}
		key := floodKey4
		if i >= 4 {
			key = floodKey6
		}
		if !strings.HasSuffix(r.body, " counter "+key+" @pinned counter drop") {
			t.Errorf("rule %d must count, then drop only a pinned source: %s", i, r.body)
		}
	}
	if !strings.Contains(rules[2].body, "meta l4proto udp update @bk_udp { @nh,96,32 limit rate over 10000/second burst 20000 packets } update @hit { @nh,96,32 }") {
		t.Errorf("udp4 rule: %s", rules[2].body)
	}
	if !strings.Contains(rules[6].body, "meta nfproto ipv6 ip6 saddr fd11:17ec:184c::/96 meta l4proto udp update @bk_udp { @nh,160,32 limit rate over 10000/second") {
		t.Errorf("udp6 rule must key the guest /96 by its last 32 bits, in the same bucket: %s", rules[6].body)
	}
	if !strings.Contains(rules[0].body, "ct state new ct status & confirmed == 0 update @bk_nc") {
		t.Errorf("newconn must count a connection's first packet only: %s", rules[0].body)
	}
	if !strings.Contains(rules[1].body, "tcp flags & (syn | ack) == syn") {
		t.Errorf("syn rule must not match SYN-ACK: %s", rules[1].body)
	}
	if !strings.Contains(rules[7].body, "icmpv6 type != { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert") {
		t.Errorf("icmp6 rule must leave neighbour discovery alone: %s", rules[7].body)
	}
}

// The guest /96 the IPv6 rules match is the one l2iso derives addresses in,
// and its last 32 bits are the IPv4 address the IPv4 rules key by.
func TestFloodGuest6MatchesDerivedAddresses(t *testing.T) {
	v6, ok := l2iso.GuestIP6("10.42.3.7")
	if !ok {
		t.Fatal("no derived address")
	}
	if got := floodAddrOf([]byte(`"` + v6 + `"`)); got != "10.42.3.7" {
		t.Fatalf("derived %s maps to %q, want 10.42.3.7", v6, got)
	}
	if floodGuest6.Bits() != 96 {
		t.Fatalf("guest prefix must be a /96, got %s", floodGuest6)
	}
	if k, _ := floodKeyOf("10.42.3.7"); k != "0x0a2a0307" {
		t.Fatalf("key of 10.42.3.7 = %s", k)
	}
	// 170525447 = 0x0a2a0307, as nft -j lists a 32-bit key.
	if got := floodAddrOf([]byte(`170525447`)); got != "10.42.3.7" {
		t.Fatalf("numeric key maps to %q", got)
	}
}

func TestFloodRulesOther(t *testing.T) {
	rules := floodRules(floodLimits{OtherPPS: 1000, Mode: floodModeDrop})
	want := []struct{ comment, set, match string }{
		{"ptf-oth4-1000-d-v2", "bk_oth", "meta l4proto != { tcp, udp, icmp } update @bk_oth"},
		{"ptf-inv4-1000-d-v2", "bk_oth", "meta l4proto { tcp, udp, icmp } ct state invalid update @bk_oth"},
		{"ptf-oth6-1000-d-v2", "bk_oth", "meta l4proto != { tcp, udp, ipv6-icmp } update @bk_oth"},
		{"ptf-inv6-1000-d-v2", "bk_oth", "meta l4proto { tcp, udp, ipv6-icmp } ct state invalid update @bk_oth"},
	}
	if len(rules) != len(want) {
		t.Fatalf("want %d rules, got %d", len(want), len(rules))
	}
	for i, w := range want {
		if rules[i].comment != w.comment || rules[i].set != w.set || !strings.Contains(rules[i].body, w.match) {
			t.Errorf("rule %d: got %+v want %+v", i, rules[i], w)
		}
	}
	s := floodNftScript(floodLimits{OtherPPS: 1000, Mode: floodModeDrop})
	if strings.Count(s, "add set inet pt_flood bk_oth ") != 1 || strings.Contains(s, "bk_inv {") {
		t.Errorf("the rules of a kind share one set:\n%s", s)
	}
	setFloodEnv(t, map[string]string{envFloodOther: "500"})
	if l := floodLimitsFromEnv(); !l.enabled() || l.OtherPPS != 500 {
		t.Errorf("PT_VM_FLOOD_OTHER_PPS alone must turn the guard on: %+v", l)
	}
}

func TestFloodRulesCounterModeNeverDrops(t *testing.T) {
	rules := floodRules(floodLimits{UDPPPS: 100, Mode: floodModeCounter})
	if len(rules) != 2 {
		t.Fatalf("one kind set: want 2 rules, got %d", len(rules))
	}
	for _, r := range rules {
		if strings.Contains(r.body, "drop") || !strings.HasSuffix(r.body, " counter") {
			t.Errorf("counter mode must not drop: %s", r.body)
		}
		if !strings.Contains(r.comment, "-c-") {
			t.Errorf("mode must be in the comment so a mode change rebuilds: %s", r.comment)
		}
	}
}

func TestFloodScript(t *testing.T) {
	s := floodNftScript(floodLimits{SynPS: 300, UDPPPS: 10000, Mode: floodModeDrop})
	for _, want := range []string{
		"add table inet pt_flood\ndelete table inet pt_flood\nadd table inet pt_flood\n",
		"add set inet pt_flood bk_syn { typeof @nh,96,32; size 65536; flags dynamic,timeout; timeout 1m; }",
		"add set inet pt_flood bk_udp { typeof @nh,96,32; size 65536; flags dynamic,timeout; timeout 1m; }",
		"add set inet pt_flood hit { typeof @nh,96,32; size 65536; flags dynamic,timeout; timeout 10m; counter; }",
		"add set inet pt_flood pinned { typeof @nh,96,32; size 65536; }",
		"add chain inet pt_flood ptf_pre { type filter hook prerouting priority -150; policy accept; }",
		`comment "ptf-udp6-10000-d-v2"`,
	} {
		if !strings.Contains(s, want) {
			t.Errorf("script missing %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, "set inet pt_flood bk_nc ") || strings.Contains(s, "set inet pt_flood bk_icmp ") || strings.Contains(s, "set inet pt_flood udp4 ") || strings.Contains(s, "hit6") {
		t.Errorf("unset kinds and per-family sets must not exist:\n%s", s)
	}
	if os.Getenv("FLOOD_PRINT") != "" {
		t.Log("\n" + floodNftScript(floodLimits{NewConnPS: 200, SynPS: 300, UDPPPS: 10000, ICMPPPS: 50, OtherPPS: 1000, Mode: floodModeDrop}))
	}
}

func TestFloodPinnedScript(t *testing.T) {
	if got := floodPinnedScript([]string{"10.42.0.7", "bogus", "fd11::1", "10.42.1.2"}); got != "flush set inet pt_flood pinned\nadd element inet pt_flood pinned { 0x0a2a0007, 0x0a2a0102 }\n" {
		t.Fatalf("pinned script: %q", got)
	}
	if got := floodPinnedScript(nil); got != "flush set inet pt_flood pinned\n" {
		t.Fatalf("empty pinned script must only flush: %q", got)
	}
}

// floodListing is `nft -j list table inet pt_flood` as nft 1.0.9 printed it on
// jang for the v2 shape (UDP limit 10000, drop), after a flood from 10.42.0.7
// on both families; trimmed to what the parser reads.
const floodListing = `{"nftables": [{"metainfo": {"version": "1.0.9", "release_name": "Old Doc Yak #3", "json_schema_version": 1}},
{"table": {"family": "inet", "name": "pt_flood", "handle": 9}},
{"set": {"family": "inet", "name": "bk_udp", "table": "pt_flood", "type": "integer", "handle": 1, "size": 65536, "flags": ["timeout", "dynamic"], "timeout": 60}},
{"set": {"family": "inet", "name": "hit", "table": "pt_flood", "type": "integer", "handle": 3, "size": 65536, "flags": ["timeout", "dynamic"], "timeout": 600, "stmt": [{"counter": null}],
  "elem": [{"elem": {"val": 170524679, "timeout": 600, "expires": 588, "counter": {"packets": 1234, "bytes": 99}}}, {"elem": {"val": 170524680, "timeout": 600, "expires": 590, "counter": {"packets": 10, "bytes": 9}}}]}},
{"set": {"family": "inet", "name": "pinned", "table": "pt_flood", "type": "integer", "handle": 4, "size": 65536, "elem": [170524679]}},
{"chain": {"family": "inet", "table": "pt_flood", "name": "ptf_pre", "handle": 5, "type": "filter", "hook": "prerouting", "prio": -150, "policy": "accept"}},
{"rule": {"family": "inet", "table": "pt_flood", "chain": "ptf_pre", "handle": 6, "comment": "ptf-udp4-10000-d-v2", "expr": [{"match": {"op": "==", "left": {"meta": {"key": "iifname"}}, "right": "pt-br0"}}, {"counter": {"packets": 1000, "bytes": 99}}, {"match": {"op": "==", "left": {"payload": {"protocol": "ip", "field": "saddr"}}, "right": "@pinned"}}, {"counter": {"packets": 990, "bytes": 90}}, {"drop": null}]}},
{"rule": {"family": "inet", "table": "pt_flood", "chain": "ptf_pre", "handle": 7, "comment": "ptf-udp6-10000-d-v2", "expr": [{"counter": {"packets": 244, "bytes": 0}}, {"match": {"op": "==", "left": {"payload": {"base": "nh", "offset": 160, "len": 32}}, "right": "@pinned"}}, {"counter": {"packets": 234, "bytes": 0}}, {"drop": null}]}}
]}`

func TestParseFloodState(t *testing.T) {
	st, err := parseFloodState([]byte(floodListing))
	if err != nil {
		t.Fatal(err)
	}
	if !st.chainOK {
		t.Fatal("chain spec should match")
	}
	if got := st.hits["10.42.0.7"]; got != 1234 {
		t.Errorf("hits: got %d (%v)", got, st.hits)
	}
	if got := st.over["ptf-udp4-10000-d-v2"]; got != 1000 {
		t.Errorf("over counter: got %d", got)
	}
	if got := st.dropped["ptf-udp6-10000-d-v2"]; got != 234 {
		t.Errorf("dropped counter: got %d", got)
	}
	if !st.pinned["10.42.0.7"] || st.pinned["10.42.0.8"] || len(st.pinned) != 1 {
		t.Errorf("pinned: %v", st.pinned)
	}
	want := floodRules(floodLimits{UDPPPS: 10000, Mode: floodModeDrop})
	if !floodMatches(st, want) {
		t.Errorf("listing should match the wanted rules: %v", st.comments)
	}
	if floodMatches(st, floodRules(floodLimits{UDPPPS: 20000, Mode: floodModeDrop})) {
		t.Error("a changed rate must not match")
	}
	if floodMatches(st, floodRules(floodLimits{UDPPPS: 10000, Mode: floodModeCounter})) {
		t.Error("a changed mode must not match")
	}
	if floodMatches(nil, want) {
		t.Error("an absent table must not match")
	}
	v1 := strings.ReplaceAll(floodListing, "-v2", "-v1")
	st1, _ := parseFloodState([]byte(v1))
	if floodMatches(st1, want) {
		t.Error("a table of the old shape (v1) must be rebuilt")
	}
}

func TestFloodReconcileOffIsNoop(t *testing.T) {
	calls := 0
	old := meterNft
	meterNft = func(stdin string, args ...string) ([]byte, error) { calls++; return nil, nil }
	defer func() { meterNft = old }()
	withFloodState(t, floodLimits{Mode: floodModeDrop})
	floodGuardReconcile()
	if calls != 0 {
		t.Fatalf("off must not call nft from the self-heal loop, got %d calls", calls)
	}
}

// --- drop only where anti-spoof pins the source -----------------------------

// armAntispoof sets anti-spoof's in-memory state and the bridge table the
// pinned-source check reads.
func armAntispoof(t *testing.T, r *nftRecorder, mode string, installed bool, exempt []string, tapIPs [][2]string, tapIP6s [][2]string) {
	t.Helper()
	t.Setenv("PT_L2_ISOLATION", mode)
	l2Mu.Lock()
	antispoofInstalled, antispoofExempt = installed, exempt
	l2Mu.Unlock()
	elems := func(v [][2]string) string {
		parts := make([]string, 0, len(v))
		for _, p := range v {
			parts = append(parts, `{"concat":["`+p[0]+`","`+p[1]+`"]}`)
		}
		return strings.Join(parts, ",")
	}
	r.tables["bridge pt_l2_v1"] = `{"nftables":[
 {"table":{"family":"bridge","name":"pt_l2_v1"}},
 {"set":{"family":"bridge","name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],"elem":[` + elems(tapIPs) + `]}},
 {"set":{"family":"bridge","name":"tap_ip6","table":"pt_l2_v1","type":["ifname","ipv6_addr"],"elem":[` + elems(tapIP6s) + `]}}
]}`
}

func TestAntispoofPinnedSources(t *testing.T) {
	r := newRecorder()
	r.install(t)
	two := [][2]string{{"pt-tap-1", "10.42.0.5"}, {"pt-tap-2", "10.42.0.6"}}

	armAntispoof(t, r, "audit", true, nil, two, nil)
	if got, why := antispoofPinnedSources(); got != nil || !strings.Contains(why, "not enforce") {
		t.Errorf("audit: got %v %q, want none (anti-spoof only counts)", got, why)
	}
	armAntispoof(t, r, "enforce", false, nil, two, nil)
	if got, why := antispoofPinnedSources(); got != nil || !strings.Contains(why, "not armed") {
		t.Errorf("disarmed: got %v %q", got, why)
	}
	armAntispoof(t, r, "enforce", true, []string{"pt-tap-9"}, two, nil)
	if got, why := antispoofPinnedSources(); got != nil || !strings.Contains(why, "pt-tap-9") {
		t.Errorf("an exempt port can forge any source: got %v %q", got, why)
	}
	armAntispoof(t, r, "enforce", true, nil, two, nil)
	if got, why := antispoofPinnedSources(); strings.Join(got, ",") != "10.42.0.5,10.42.0.6" || why != "" {
		t.Errorf("enforced: got %v %q", got, why)
	}
	// One address bound to two TAPs names neither; an IPv6 binding of the
	// derived address on another TAP unpins it too.
	v6, _ := l2iso.GuestIP6("10.42.0.6")
	armAntispoof(t, r, "enforce", true, nil,
		[][2]string{{"pt-tap-1", "10.42.0.5"}, {"pt-tap-3", "10.42.0.5"}, {"pt-tap-2", "10.42.0.6"}, {"pt-tap-4", "10.42.0.7"}},
		[][2]string{{"pt-tap-9", v6}, {"pt-tap-4", "fd11:17ec:184c:0:0:0:a2a:7"}})
	if got, _ := antispoofPinnedSources(); strings.Join(got, ",") != "10.42.0.7" {
		t.Errorf("ambiguous sources must not be pinned: got %v", got)
	}
}

// floodNftFake answers the guard's nft calls from one listing and records
// every script it is given.
type floodNftFake struct {
	listing string
	scripts []string
	failSet bool
}

func (f *floodNftFake) install(t *testing.T) {
	t.Helper()
	old := meterNft
	meterNft = func(stdin string, args ...string) ([]byte, error) {
		if strings.Join(args, " ") == "-j list table inet pt_flood" {
			if f.listing == "" {
				return []byte("Error: No such file or directory"), errors.New("exit 1")
			}
			return []byte(f.listing), nil
		}
		if stdin != "" {
			f.scripts = append(f.scripts, stdin)
			if f.failSet && strings.Contains(stdin, "add element") {
				return []byte("Error: busy"), errors.New("exit 1")
			}
		}
		return nil, nil
	}
	t.Cleanup(func() { meterNft = old })
}

func TestFloodSyncPinnedFollowsAntispoof(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withFloodState(t, floodLimits{UDPPPS: 10000, Mode: floodModeDrop})
	setVMsByID(t, map[string]*vmEntry{
		"sbx_a": {tapName: "pt-tap-1", ip: "10.42.0.7"},
		"sbx_b": {tapName: "pt-tap-2", ip: "10.42.0.9"},
	})
	f := &floodNftFake{listing: floodListing} // @pinned holds 10.42.0.7
	f.install(t)
	logs := captureLog(t)

	// Enforced, both bound: 10.42.0.9 is added.
	armAntispoof(t, r, "enforce", true, nil, [][2]string{{"pt-tap-1", "10.42.0.7"}, {"pt-tap-2", "10.42.0.9"}}, nil)
	floodSyncPinned(nil)
	if len(f.scripts) != 1 || f.scripts[0] != "flush set inet pt_flood pinned\nadd element inet pt_flood pinned { 0x0a2a0007, 0x0a2a0009 }\n" {
		t.Fatalf("pinned not synced: %q", f.scripts)
	}
	if s := floodStatusSnapshot(); s.Pinned != 2 || s.LogOnly != 0 || s.Reason != "" || s.Over != 1244 || s.Dropped != 1224 {
		t.Errorf("status: %+v", s)
	}
	if !strings.Contains(logs(), "drop mode armed") {
		t.Errorf("arming must be logged: %q", logs())
	}

	// Anti-spoof drops to audit: @pinned is flushed, every sandbox is log-only,
	// and the log and status say why.
	f.scripts = nil
	armAntispoof(t, r, "audit", true, nil, [][2]string{{"pt-tap-1", "10.42.0.7"}, {"pt-tap-2", "10.42.0.9"}}, nil)
	floodSyncPinned(nil)
	if len(f.scripts) != 1 || f.scripts[0] != "flush set inet pt_flood pinned\n" {
		t.Fatalf("audit must empty @pinned: %q", f.scripts)
	}
	s := floodStatusSnapshot()
	if s.Pinned != 0 || s.LogOnly != 2 || !strings.Contains(s.Reason, "not enforce") {
		t.Errorf("status: %+v", s)
	}
	if !strings.Contains(logs(), "LOG-ONLY, drop mode not armed: PT_L2_ISOLATION is not enforce") {
		t.Errorf("log-only must be logged with its reason: %q", logs())
	}

	// Already in step: no write.
	f.scripts = nil
	f.listing = strings.Replace(floodListing, `"elem": [170524679]`, `"elem": []`, 1)
	floodSyncPinned(nil)
	if len(f.scripts) != 0 {
		t.Errorf("in step must not write: %q", f.scripts)
	}
}

func TestFloodSyncPinnedWriteFailureFlushes(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withFloodState(t, floodLimits{UDPPPS: 10000, Mode: floodModeDrop})
	setVMsByID(t, map[string]*vmEntry{"sbx_a": {tapName: "pt-tap-1", ip: "10.42.0.7"}})
	f := &floodNftFake{listing: floodListing, failSet: true}
	f.install(t)
	captureLog(t)
	armAntispoof(t, r, "enforce", true, nil, [][2]string{{"pt-tap-1", "10.42.0.7"}, {"pt-tap-2", "10.42.0.9"}}, nil)
	floodSyncPinned(nil)
	if len(f.scripts) != 2 || f.scripts[1] != "flush set inet pt_flood pinned\n" {
		t.Fatalf("a failed write must fall back to a flush: %q", f.scripts)
	}
	if s := floodStatusSnapshot(); s.Pinned != 0 || !strings.Contains(s.Reason, "could not be written") {
		t.Errorf("status: %+v", s)
	}
}

func TestFloodCounterModePinsNothing(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withFloodState(t, floodLimits{UDPPPS: 10000, Mode: floodModeCounter})
	f := &floodNftFake{listing: floodListing}
	f.install(t)
	captureLog(t)
	armAntispoof(t, r, "enforce", true, nil, [][2]string{{"pt-tap-1", "10.42.0.7"}}, nil)
	floodSyncPinned(nil)
	if len(f.scripts) != 1 || f.scripts[0] != "flush set inet pt_flood pinned\n" {
		t.Fatalf("counter mode keeps @pinned empty: %q", f.scripts)
	}
}

// A rebuilt table starts with @pinned empty; the same pass fills it, so drop
// mode does not wait a minute after an install.
func TestFloodReconcileInstallThenPins(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withFloodState(t, floodLimits{UDPPPS: 10000, Mode: floodModeDrop})
	setVMsByID(t, map[string]*vmEntry{"sbx_a": {tapName: "pt-tap-1", ip: "10.42.0.7"}})
	empty := strings.Replace(floodListing, `"elem": [170524679]`, `"elem": []`, 1)
	f := &floodNftFake{}
	old := meterNft
	meterNft = func(stdin string, args ...string) ([]byte, error) {
		if strings.Join(args, " ") == "-j list table inet pt_flood" {
			if f.listing == "" {
				return []byte("Error: No such file or directory"), errors.New("exit 1")
			}
			return []byte(f.listing), nil
		}
		f.scripts = append(f.scripts, stdin)
		f.listing = empty // the install leaves the table, @pinned empty
		return nil, nil
	}
	t.Cleanup(func() { meterNft = old })
	captureLog(t)
	armAntispoof(t, r, "enforce", true, nil, [][2]string{{"pt-tap-1", "10.42.0.7"}}, nil)
	floodGuardReconcile()
	if len(f.scripts) != 2 || !strings.HasPrefix(f.scripts[0], "add table inet pt_flood") || f.scripts[1] != "flush set inet pt_flood pinned\nadd element inet pt_flood pinned { 0x0a2a0007 }\n" {
		t.Fatalf("install then pin: %q", f.scripts)
	}
}

// ensureAntispoof wakes the flood guard when what it pins may have changed.
func TestEnsureAntispoofWakesFloodGuardOnChange(t *testing.T) {
	r := newRecorder()
	r.install(t)
	drain := func() bool {
		select {
		case <-floodPinWake:
			return true
		default:
			return false
		}
	}
	drain()
	t.Setenv("PT_L2_ISOLATION", "enforce")
	armedJSON := strings.Replace(bridgeTableJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		armedAntispoofRules(l2iso.ModeEnforce)+`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	r.tables["bridge pt_l2_v1"] = armedJSON
	setBrif(t, "pt-tap-1")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})
	ensureAntispoof() // disarmed -> armed
	if !drain() {
		t.Fatal("arming anti-spoof must wake the flood guard")
	}
	ensureAntispoof() // steady state
	if drain() {
		t.Fatal("a steady-state pass must not wake it")
	}
	setBrif(t, "pt-tap-1", "pt-tap-2") // an uncovered port: exempt
	ensureAntispoof()
	if !drain() {
		t.Fatal("exempting a port must wake the flood guard")
	}
}

func TestStageTapBindingsWakesFloodGuard(t *testing.T) {
	r := newRecorder()
	r.install(t)
	select {
	case <-floodPinWake:
	default:
	}
	stageTapBindings("pt-tap-5", l2iso.Binding{Tap: "pt-tap-5", IP: "10.42.0.5", MAC: "02:42:00:00:00:05"})
	select {
	case <-floodPinWake:
	default:
		t.Fatal("binding a TAP must wake the flood guard")
	}
}

func TestFloodLogHitsSaysDroppedOrLogOnly(t *testing.T) {
	withFloodState(t, floodLimits{UDPPPS: 10000, Mode: floodModeDrop})
	setVMsByID(t, map[string]*vmEntry{"sbx_pinned": {ip: "10.42.0.7"}, "sbx_loose": {ip: "10.42.0.8"}})
	logs := captureLog(t)
	st, err := parseFloodState([]byte(floodListing))
	if err != nil {
		t.Fatal(err)
	}
	floodLogHits(st)
	out := logs()
	if !strings.Contains(out, "sbx_pinned (10.42.0.7) went over a packet-rate limit: 1234 packets over, dropped") {
		t.Errorf("pinned sandbox: %q", out)
	}
	if !strings.Contains(out, "sbx_loose (10.42.0.8) went over a packet-rate limit: 10 packets over, counted only, NOT dropped (log-only") {
		t.Errorf("unpinned sandbox must be log-only: %q", out)
	}
}

// The scripts must parse in a real nft: a bare set name such as "udp" or
// "icmp" is a keyword and failed the whole table on nft 1.0.9, which no string
// check above caught. Needs root and nft (`nft -c` checks without
// committing); skipped elsewhere.
func TestFloodScriptsParseInNft(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root for nft -c")
	}
	if _, err := exec.LookPath("nft"); err != nil {
		t.Skip("no nft")
	}
	for _, l := range []floodLimits{
		{NewConnPS: 200, SynPS: 300, UDPPPS: 10000, ICMPPPS: 50, OtherPPS: 1000, Mode: floodModeDrop},
		{NewConnPS: 200, SynPS: 300, UDPPPS: 10000, ICMPPPS: 50, OtherPPS: 1000, Mode: floodModeCounter},
	} {
		script := floodNftScript(l) + floodPinnedScript([]string{"10.42.0.7", "10.42.1.2"})
		cmd := exec.Command("nft", "-c", "-f", "-")
		cmd.Stdin = strings.NewReader(script)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("nft rejects the %s script: %v\n%s\n%s", l.Mode, err, out, script)
		}
	}
}
