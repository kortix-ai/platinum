package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A real `nft -j list table inet pt_meter` (nft 1.0.2) of the sampler's part:
// two recorded flows of 10.42.9.9, one of an address no binding owns, and a
// quiet address.
const flowListingFixture = `{"nftables": [{"metainfo": {"version": "1.0.2", "json_schema_version": 1}},
{"table": {"family": "inet", "name": "pt_meter", "handle": 1}},
{"set": {"family": "inet", "name": "int4", "table": "pt_meter", "type": "ipv4_addr", "handle": 1, "flags": ["interval"], "elem": [{"prefix": {"addr": "10.0.0.0", "len": 8}}]}},
{"set": {"family": "inet", "name": "int6", "table": "pt_meter", "type": "ipv6_addr", "handle": 2, "flags": ["interval"], "elem": ["::1"]}},
{"set": {"family": "inet", "name": "fl4", "table": "pt_meter", "type": ["ipv4_addr", "ipv4_addr", "inet_proto", "inet_service"], "handle": 3, "size": 65536, "flags": ["timeout"], "timeout": 120, "elem": [
  {"elem": {"val": {"concat": ["10.42.9.9", "198.51.100.9", "tcp", 3333]}, "expires": 110}},
  {"elem": {"val": {"concat": ["10.42.9.9", "8.8.8.8", "udp", 53]}, "expires": 20}},
  {"elem": {"val": {"concat": ["10.42.1.1", "1.1.1.1", 6, 443]}, "expires": 119}},
  {"elem": {"val": {"concat": ["10.42.9.9", "1.1.1.1", "sctp", 443]}, "expires": 119}}]}},
{"set": {"family": "inet", "name": "fl6", "table": "pt_meter", "type": ["ipv6_addr", "ipv6_addr", "inet_proto", "inet_service"], "handle": 4, "size": 65536, "flags": ["timeout"], "timeout": 120, "elem": [
  {"elem": {"val": {"concat": ["fd00:0::5", "2001:db8::1", "udp", 443]}, "expires": 119}}]}},
{"set": {"family": "inet", "name": "fx4", "table": "pt_meter", "type": "ipv4_addr", "handle": 5, "elem": ["10.42.3.3"]}},
{"set": {"family": "inet", "name": "fx6", "table": "pt_meter", "type": "ipv6_addr", "handle": 6}},
{"chain": {"family": "inet", "table": "pt_meter", "name": "ptm_flow", "handle": 7, "type": "filter", "hook": "prerouting", "prio": -150, "policy": "accept"}},
{"rule": {"family": "inet", "table": "pt_meter", "chain": "ptm_flow", "handle": 9, "comment": "ptm-flow4-v1", "expr": []}},
{"rule": {"family": "inet", "table": "pt_meter", "chain": "ptm_flow", "handle": 11, "comment": "ptm-flow6-v1", "expr": []}}]}`

func TestFlowParseAndHeal(t *testing.T) {
	st, err := parseMeterState([]byte(flowListingFixture))
	if err != nil {
		t.Fatal(err)
	}
	if len(st.flows) != 4 { // the sctp element is not one of ours
		t.Fatalf("flows: %+v", st.flows)
	}
	f := st.flows[0]
	if f != (meterFlow{src: "10.42.9.9", dst: "198.51.100.9", proto: "tcp", port: 3333, age: 10 * time.Second}) {
		t.Fatalf("flow: %+v", f)
	}
	if st.flows[2].proto != "tcp" || st.flows[3].src != "fd00::5" {
		t.Fatalf("numeric proto / v6 spelling: %+v", st.flows)
	}
	if !st.quiet["10.42.3.3"] || len(st.quiet) != 1 {
		t.Fatalf("quiet: %+v", st.quiet)
	}
	if s := flowHealScript(st); s != "" {
		t.Fatalf("complete sampler produced a repair:\n%s", s)
	}

	// The meter's own fixture has none of it: sets and chain are added, and
	// nothing of the meter is touched.
	bare, _ := parseMeterState([]byte(meterListingFixture))
	s := flowHealScript(bare)
	for _, want := range []string{
		"add set inet pt_meter fl4 { type ipv4_addr . ipv4_addr . inet_proto . inet_service; flags dynamic,timeout; timeout 2m; size 65536; }",
		"add set inet pt_meter fx6 { type ipv6_addr; }",
		"add chain inet pt_meter ptm_flow { type filter hook prerouting priority -150; policy accept; }",
		`ct state new ip saddr != @fx4 ip daddr != @int4 meta l4proto { tcp, udp } update @fl4 { ip saddr . ip daddr . meta l4proto . th dport } comment "ptm-flow4-v1"`,
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("repair lacks %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, "ptm_fwd") || strings.Contains(s, "m4") || strings.Contains(s, "counter") {
		t.Fatalf("repair touches the meter:\n%s", s)
	}
	// An old rule generation is replaced in place.
	st.rules[flowChain] = []string{"ptm-flow4-v0"}
	if s := flowHealScript(st); !strings.Contains(s, "flush chain inet pt_meter ptm_flow") || strings.Contains(s, "delete chain") {
		t.Fatalf("rule repair:\n%s", s)
	}
}

func TestFlowPlan(t *testing.T) {
	st, _ := parseMeterState([]byte(flowListingFixture))
	now := time.Now()
	owners := map[string]flowOwner{
		"10.42.9.9": {sandboxID: "sbx_run", boundAt: now.Add(-time.Minute)},
		"fd00::5":   {sandboxID: "sbx_run6"},
		"10.42.1.1": {sandboxID: "sbx_plain"},
	}
	bound := []string{"sbx_new", "sbx_plain", "sbx_run", "sbx_run6"}
	runner := map[string]bool{"sbx_run": true, "sbx_run6": true, "sbx_plain": false}

	ask, flows := flowPlan(st, owners, bound, runner, map[flowKey]time.Time{}, now)
	if len(ask) != 1 || ask[0] != "sbx_new" {
		t.Fatalf("ask: %v", ask)
	}
	// sbx_plain is no runner VM: its flow never leaves. 8.8.8.8 was recorded
	// 100 s ago, before sbx_run's binding a minute ago: a previous guest's.
	got := map[string]bool{}
	for _, f := range flows {
		got[f.SandboxID+" "+f.IP+" "+f.Proto] = true
	}
	if len(flows) != 2 || !got["sbx_run 198.51.100.9 tcp"] || !got["sbx_run6 2001:db8::1 udp"] {
		t.Fatalf("flows: %+v", flows)
	}
	// Sent a moment ago: not again until flowResendAge.
	sent := map[flowKey]time.Time{{"sbx_run", "198.51.100.9", "tcp", 3333}: now}
	if _, flows := flowPlan(st, owners, bound, runner, sent, now); len(flows) != 1 || flows[0].SandboxID != "sbx_run6" {
		t.Fatalf("resent: %+v", flows)
	}
	// (Later, the binding is older than every element of this fixed listing.)
	if _, flows := flowPlan(st, owners, bound, runner, sent, now.Add(flowResendAge)); len(flows) != 3 {
		t.Fatalf("never resent: %+v", flows)
	}
}

func TestFlowReportAndQuiet(t *testing.T) {
	prevURL, prevHost, prevNft := cpURL, hostID, meterNft
	hostID = "host_test"
	var scripts []string
	meterNft = func(stdin string, args ...string) ([]byte, error) {
		scripts = append(scripts, stdin+strings.Join(args, " "))
		return nil, nil
	}
	meter.Lock()
	prevTaps := meter.byTap
	now := time.Now()
	meter.byTap = map[string]*meterBinding{
		"pt-tap-1": {sandboxID: "sbx_run", ip4: "10.42.9.9", boundAt: now.Add(-time.Minute)},
		"pt-tap-2": {sandboxID: "sbx_plain", ip4: "10.42.1.1", ip6: "fd00::101"},
	}
	meter.Unlock()
	flowRunner, flowSent = map[string]bool{}, map[flowKey]time.Time{}
	t.Cleanup(func() {
		cpURL, hostID, meterNft = prevURL, prevHost, prevNft
		meter.Lock()
		meter.byTap = prevTaps
		meter.Unlock()
		flowRunner, flowSent = map[string]bool{}, map[flowKey]time.Time{}
	})

	var bodies []map[string]json.RawMessage
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/hosts/host_test/egress-flows" {
			t.Errorf("path %s", r.URL.Path)
		}
		var body map[string]json.RawMessage
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		_ = json.NewEncoder(w).Encode(map[string]any{"runners": []string{"sbx_run"}})
	}))
	defer srv.Close()
	cpURL = srv.URL

	st, _ := parseMeterState([]byte(flowListingFixture))
	// Tick 1: both asked, no flow sent before an answer. sbx_plain is quieted;
	// 10.42.3.3 (no binding) leaves the skip set.
	flowReportOnce(st, now)
	if len(bodies) != 1 || string(bodies[0]["ask"]) != `["sbx_plain","sbx_run"]` || string(bodies[0]["flows"]) != "[]" && string(bodies[0]["flows"]) != "null" {
		t.Fatalf("tick 1: %+v", bodies)
	}
	all := strings.Join(scripts, "\n")
	for _, want := range []string{"add element inet pt_meter fx4 { 10.42.1.1 }", "add element inet pt_meter fx6 { fd00::101 }", "delete element inet pt_meter fx4 { 10.42.3.3 }"} {
		if !strings.Contains(all, want) {
			t.Fatalf("skip sets lack %q:\n%s", want, all)
		}
	}
	if strings.Contains(all, "10.42.9.9") {
		t.Fatalf("a runner VM was quieted:\n%s", all)
	}
	meter.Lock()
	quiet := meter.byTap["pt-tap-2"].quiet
	dels := flowUnquietDels(meter.byTap["pt-tap-2"])
	meter.Unlock()
	if !quiet || len(dels) != 2 {
		t.Fatalf("binding not quiet: %v %v", quiet, dels)
	}

	// Tick 2: the runner VM's flow goes; nothing is asked.
	flowReportOnce(st, now.Add(30*time.Second))
	if len(bodies) != 2 || string(bodies[1]["ask"]) != "null" && string(bodies[1]["ask"]) != "[]" {
		t.Fatalf("tick 2: %s", bodies[1]["ask"])
	}
	var flows []flowWire
	_ = json.Unmarshal(bodies[1]["flows"], &flows)
	if len(flows) != 1 || flows[0] != (flowWire{SandboxID: "sbx_run", IP: "198.51.100.9", Port: 3333, Proto: "tcp"}) {
		t.Fatalf("tick 2 flows: %s", bodies[1]["flows"])
	}
	// Tick 3: nothing new, no POST.
	flowReportOnce(st, now.Add(30*time.Second))
	if len(bodies) != 2 {
		t.Fatalf("idle tick posted: %+v", bodies[2:])
	}
}
