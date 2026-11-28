package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// A real `nft -j list table inet pt_meter` (nft 1.1.6), trimmed.
const meterListingFixture = `{"nftables": [{"metainfo": {"version": "1.1.6", "json_schema_version": 1}},
{"table": {"family": "inet", "name": "pt_meter", "handle": 1}},
{"chain": {"family": "inet", "table": "pt_meter", "name": "ptm_fwd", "handle": 1, "type": "filter", "hook": "forward", "prio": 50, "policy": "accept"}},
{"chain": {"family": "inet", "table": "pt_meter", "name": "ptm_in", "handle": 2, "type": "filter", "hook": "input", "prio": 50, "policy": "accept"}},
{"counter": {"family": "inet", "name": "eg_sbx_abc_0011aabb", "table": "pt_meter", "handle": 10, "packets": 9, "bytes": 4096}},
{"counter": {"family": "inet", "name": "egx_612d62_ffffffff", "table": "pt_meter", "handle": 11, "packets": 0, "bytes": 0}},
{"counter": {"family": "inet", "name": "someone_elses", "table": "pt_meter", "handle": 12, "packets": 1, "bytes": 77}},
{"set": {"family": "inet", "name": "int4", "table": "pt_meter", "type": "ipv4_addr", "handle": 3, "flags": ["interval"], "elem": [{"prefix": {"addr": "10.0.0.0", "len": 8}}]}},
{"set": {"family": "inet", "name": "int6", "table": "pt_meter", "type": "ipv6_addr", "handle": 4, "flags": ["interval"], "elem": ["::1", {"prefix": {"addr": "fc00::", "len": 7}}]}},
{"map": {"family": "inet", "name": "m4", "table": "pt_meter", "type": "ipv4_addr", "handle": 5, "map": "counter", "elem": [["10.42.9.9", "eg_sbx_abc_0011aabb"]]}},
{"map": {"family": "inet", "name": "m6", "table": "pt_meter", "type": "ipv6_addr", "handle": 6, "map": "counter", "elem": [["fd00::1", "eg_sbx_abc_0011aabb"]]}},
{"rule": {"family": "inet", "table": "pt_meter", "chain": "ptm_fwd", "handle": 7, "comment": "ptm-fwd4-v1", "expr": []}},
{"rule": {"family": "inet", "table": "pt_meter", "chain": "ptm_fwd", "handle": 8, "comment": "ptm-fwd6-v1", "expr": []}},
{"rule": {"family": "inet", "table": "pt_meter", "chain": "ptm_in", "handle": 9, "comment": "ptm-inp4-v1", "expr": []}}]}`

func TestMeterCounterNameRoundTrip(t *testing.T) {
	for _, id := range []string{"sbx_01ABCdef", "a-b", "x.y/z"} {
		n, ok := meterCounterName(id, "0011aabb")
		if !ok {
			t.Fatalf("%q: not encodable", id)
		}
		for _, c := range n {
			if !(c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z') {
				t.Fatalf("%q -> %q: char %q is not a bare nft identifier", id, n, c)
			}
		}
		sid, ep, ok := parseMeterCounterName(n)
		if !ok || sid != id || ep != "0011aabb" {
			t.Fatalf("%q -> %q -> (%q,%q,%v)", id, n, sid, ep, ok)
		}
	}
	for _, bad := range []string{"someone_elses", "eg_sbx_x_XYZ", "eg__0011aabb", "egx_zz_0011aabb", "ptm_fwd"} {
		if _, _, ok := parseMeterCounterName(bad); ok {
			t.Fatalf("%q parsed as ours", bad)
		}
	}
	if _, ok := meterCounterName("sbx_1", "short"); ok {
		t.Fatal("bad epoch accepted")
	}
}

func TestMeterStateParseAndRecords(t *testing.T) {
	st, err := parseMeterState([]byte(meterListingFixture))
	if err != nil {
		t.Fatal(err)
	}
	if st.counters["eg_sbx_abc_0011aabb"] != 4096 || st.m4["10.42.9.9"] != "eg_sbx_abc_0011aabb" || st.m6["fd00::1"] != "eg_sbx_abc_0011aabb" {
		t.Fatalf("parse: %+v", st)
	}
	// A complete table needs no repair.
	if s := meterHealScript(st); s != "" {
		t.Fatalf("complete table produced a repair:\n%s", s)
	}
	// Only our non-zero counters become records; an acked value is not resent.
	now := time.Now()
	recs := meterLiveRecords(st, nil, now)
	if len(recs) != 1 || recs[0] != (meterRecord{SandboxID: "sbx_abc", Epoch: "0011aabb", EgressBytes: 4096}) {
		t.Fatalf("records: %+v", recs)
	}
	acked := map[meterKey]meterAck{{"sbx_abc", "0011aabb"}: {bytes: 4096, at: now}}
	if recs := meterLiveRecords(st, acked, now); len(recs) != 0 {
		t.Fatalf("unchanged value resent: %+v", recs)
	}
	// ...until the refresh interval passes: the CP's cursor must not go idle
	// long enough to be pruned while the epoch is live.
	if recs := meterLiveRecords(st, acked, now.Add(meterRefreshEvery)); len(recs) != 1 {
		t.Fatalf("unchanged value never refreshed: %+v", recs)
	}
	// A chain at the wrong priority is rebuilt; the counters are never touched.
	st.chains[meterFwdChain] = meterChainSpec{typ: "filter", hook: "forward", prio: 0, base: true}
	s := meterHealScript(st)
	if !strings.Contains(s, "delete chain inet pt_meter ptm_fwd") || strings.Contains(s, "ptm_in") || strings.Contains(s, "counter inet") || strings.Contains(s, "delete table") {
		t.Fatalf("repair:\n%s", s)
	}
}

func TestMeterSpoolAckAndReport(t *testing.T) {
	prevData, prevURL, prevHost, prevNft := dataRoot, cpURL, hostID, meterNft
	dataRoot = t.TempDir()
	hostID = "host_test"
	t.Cleanup(func() { dataRoot, cpURL, hostID, meterNft = prevData, prevURL, prevHost, prevNft })
	meterNft = func(stdin string, args ...string) ([]byte, error) { return []byte(meterListingFixture), nil }
	meterLastAcked = map[meterKey]meterAck{}

	now := time.Now()
	for _, r := range []meterRecord{
		{SandboxID: "sbx_a", Epoch: "00000001", EgressBytes: 10, Final: true, At: now.Unix()},
		{SandboxID: "sbx_a", Epoch: "00000001", EgressBytes: 30, Final: true, At: now.Unix()}, // dup key: max wins
		{SandboxID: "sbx_b", Epoch: "00000002", EgressBytes: 5, Final: true, At: now.Unix()},
		{SandboxID: "sbx_old", Epoch: "00000003", EgressBytes: 5, Final: true, At: now.Add(-8 * 24 * time.Hour).Unix()},
	} {
		if err := meterSpoolAppend(r); err != nil {
			t.Fatal(err)
		}
	}

	// An older CP without the route: everything stays.
	var status = http.StatusNotFound
	var got []meterRecord
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/hosts/host_test/net-usage" {
			t.Errorf("path %s", r.URL.Path)
		}
		var body struct {
			AgentInstanceID string        `json:"agentInstanceId"`
			Records         []meterRecord `json:"records"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.AgentInstanceID == "" {
			t.Error("no agentInstanceId")
		}
		got = body.Records
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		// Ack everything except sbx_b's final.
		var acked []map[string]string
		for _, rec := range body.Records {
			if rec.SandboxID != "sbx_b" {
				acked = append(acked, map[string]string{"sandboxId": rec.SandboxID, "epoch": rec.Epoch})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"acked": acked})
	}))
	defer srv.Close()
	cpURL = srv.URL

	meterReportOnce(now)
	if len(meterSpoolPending(now)) != 2 {
		t.Fatalf("404 must keep the spool (minus the expired record): %+v", meterSpoolPending(now))
	}

	status = http.StatusOK
	meterReportOnce(now)
	// Finals (deduped to the max) plus the one live counter.
	want := map[meterKey]meterRecord{
		{"sbx_a", "00000001"}:   {SandboxID: "sbx_a", Epoch: "00000001", EgressBytes: 30, Final: true},
		{"sbx_b", "00000002"}:   {SandboxID: "sbx_b", Epoch: "00000002", EgressBytes: 5, Final: true},
		{"sbx_abc", "0011aabb"}: {SandboxID: "sbx_abc", Epoch: "0011aabb", EgressBytes: 4096},
	}
	if len(got) != len(want) {
		t.Fatalf("sent %+v", got)
	}
	for _, r := range got {
		if want[meterKey{r.SandboxID, r.Epoch}] != r {
			t.Fatalf("sent %+v", got)
		}
	}
	left := meterSpoolPending(now)
	if len(left) != 1 || left[0].SandboxID != "sbx_b" {
		t.Fatalf("only the unacked final may remain: %+v", left)
	}
	// The acked live value is not resent next tick.
	got = nil
	meterReportOnce(now)
	for _, r := range got {
		if !r.Final {
			t.Fatalf("unchanged live counter resent: %+v", r)
		}
	}
}

// TestMeterNftLive drives the real nft binary. Opt-in, root only, and meant for
// a throwaway network namespace: `sudo PT_METER_LIVE_NFT=1 unshare -n ./host-agent.test -test.run TestMeterNftLive`.
func TestMeterNftLive(t *testing.T) {
	if os.Getenv("PT_METER_LIVE_NFT") != "1" || os.Geteuid() != 0 {
		t.Skip("set PT_METER_LIVE_NFT=1 and run as root in a scratch netns")
	}
	prevData := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevData })

	if _, err := ensureMeterTable(); err != nil {
		t.Fatal(err)
	}
	st, err := listMeterState()
	if err != nil || meterHealScript(st) != "" || flowHealScript(st) != "" {
		t.Fatalf("after install: err=%v repair=%q flows=%q", err, meterHealScript(st), flowHealScript(st))
	}
	meterBindTap("sbx_live", "pt-tap-test", "10.42.7.7")
	b := meter.byTap["pt-tap-test"]
	if b == nil {
		t.Fatal("not bound")
	}
	st, _ = listMeterState()
	if st.m4["10.42.7.7"] != b.counter || st.m6[b.ip6] != b.counter {
		t.Fatalf("elements: %+v %+v", st.m4, st.m6)
	}
	// Address reuse after a missed teardown: the create path takes it over.
	meter.Lock()
	delete(meter.byTap, "pt-tap-test")
	meter.Unlock()
	meterBindTap("sbx_next", "pt-tap-other", "10.42.7.7")
	nb := meter.byTap["pt-tap-other"]
	st, _ = listMeterState()
	if nb == nil || st.m4["10.42.7.7"] != nb.counter {
		t.Fatalf("steal failed: %+v", st.m4)
	}
	// No traffic in a scratch netns, so the final is zero and not spooled.
	meterReleaseTap("pt-tap-other")
	st, _ = listMeterState()
	if _, ok := st.counters[nb.counter]; ok || st.m4["10.42.7.7"] != "" {
		t.Fatalf("release left state: %+v %+v", st.counters, st.m4)
	}
	// The orphan from the missed teardown is finalized by reconcile (no VMs).
	netMeterReconcile()
	st, _ = listMeterState()
	if len(st.counters) != 0 {
		t.Fatalf("orphans left: %+v", st.counters)
	}
}
