package fileapi

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"syscall"
	"testing"
)

// The control plane's batch sets a quota and reads usage; a write past the
// quota answers 507 volume_full; usage counts what was written.
func TestUsageAndQuota(t *testing.T) {
	r := newRig(t)
	if x := r.put("uv", "/a", bytes.Repeat([]byte("a"), 3<<20), nil); x.status != 201 && x.status != 200 {
		t.Fatalf("put: %d %s", x.status, x.body)
	}
	batch := func(body string) map[string]any {
		req, _ := http.NewRequest("POST", r.srv.URL+"/v1/usage", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+testToken)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		var m map[string]any
		if res.StatusCode != 200 || json.Unmarshal(b, &m) != nil {
			t.Fatalf("batch: %d %s", res.StatusCode, b)
		}
		return m
	}
	m := batch(`{"volumes":[{"id":"uv","max_bytes":4194304},{"id":"none"}]}`)
	u := m["volumes"].(map[string]any)["uv"].(map[string]any)
	if u["bytes"].(float64) != 3<<20 || u["max"].(float64) != 4<<20 || u["files"].(float64) != 1 {
		t.Fatalf("usage %v", u)
	}
	if n := m["volumes"].(map[string]any)["none"].(map[string]any); n["exists"].(bool) {
		t.Fatalf("usage of a volume never mounted: %v", n)
	}
	// 2 MiB more does not fit in 4 MiB
	x := r.put("uv", "/b", bytes.Repeat([]byte("b"), 2<<20), nil)
	if x.status != 507 || x.json(t)["code"] != "volume_full" {
		t.Fatalf("put past the quota: %d %s", x.status, x.body)
	}
	if x := r.do("PUT", "uv", "quota", url.Values{"max_bytes": {"none"}}, nil); x.status != 200 {
		t.Fatalf("clear quota: %d %s", x.status, x.body)
	}
	x = r.do("GET", "uv", "usage", nil, nil)
	if x.status != 200 || x.json(t)["max"] != nil {
		t.Fatalf("usage after clear: %d %s", x.status, x.body)
	}
}

// A quota of 0 (an empty volume of an org with no storage left) was taken
// as no quota: metad cleared it and mounts stopped counting, so a mounted
// writer grew the volume freely. 0 now refuses growth, through a mount as
// through the file API, at registration and after each metering pass;
// no_limit is what clears a quota.
func TestZeroQuotaRefusesMountedGrowth(t *testing.T) {
	r := newRig(t)
	batch := func(body string) {
		req, _ := http.NewRequest("POST", r.srv.URL+"/v1/usage", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+testToken)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != 200 || bytes.Contains(b, []byte(`"zq":"`)) {
			t.Fatalf("batch: %d %s", res.StatusCode, b)
		}
	}
	data := bytes.Repeat([]byte("z"), 4<<10)                       // kept in the metadata store: only the quota can refuse it
	batch(`{"volumes":[{"id":"zq","org":"org_1","max_bytes":0}]}`) // registration
	m := r.mount("zq", "h1/zq", nil)
	if _, e := m.LibCreateFile(1, "before", data); e != syscall.ENOSPC {
		t.Fatalf("a mounted write at a 0 quota (registered): errno %v, want ENOSPC", e)
	}
	batch(`{"volumes":[{"id":"zq","max_bytes":0}]}`) // a metering pass
	m.QuotaChanged()
	if _, e := m.LibCreateFile(1, "after", data); e != syscall.ENOSPC {
		t.Fatalf("a mounted write at a 0 quota (after metering): errno %v, want ENOSPC", e)
	}
	if x := r.put("zq", "/api", data, nil); x.status != 507 {
		t.Fatalf("a file API write at a 0 quota: %d %s", x.status, x.body)
	}
	batch(`{"volumes":[{"id":"zq","no_limit":true}]}`)
	m.QuotaChanged()
	if _, e := m.LibCreateFile(1, "free", data); e != 0 {
		t.Fatalf("a mounted write with no quota: errno %v", e)
	}
}

// The control plane registers a new volume's org and quota before anything
// mounts it (vol/service.ts createSharedfsVolume): the very first write is
// held to that quota, not one metering pass later.
func TestQuotaBeforeFirstMount(t *testing.T) {
	r := newRig(t)
	req, _ := http.NewRequest("POST", r.srv.URL+"/v1/usage", strings.NewReader(`{"volumes":[{"id":"fresh","org":"org_1","max_bytes":2097152}]}`))
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || bytes.Contains(b, []byte(`"fresh":"`)) {
		t.Fatalf("register: %d %s", res.StatusCode, b)
	}
	if x := r.put("fresh", "/small", bytes.Repeat([]byte("y"), 1<<20), nil); x.status != 201 && x.status != 200 {
		t.Fatalf("write within the quota: %d %s", x.status, x.body)
	}
	x := r.put("fresh", "/big", bytes.Repeat([]byte("x"), 3<<20), nil)
	if x.status != 507 || x.json(t)["code"] != "volume_full" {
		t.Fatalf("write past the quota set at create: %d %s", x.status, x.body)
	}
}

// The metering pass carries each org's write budget (limits.org_overrides
// sfsWriteOpsPerSec): metad applies it to the org, and 0 restores the default.
func TestUsageBatchSetsOrgWriteBudget(t *testing.T) {
	r := newRig(t)
	post := func(body string) {
		req, _ := http.NewRequest("POST", r.srv.URL+"/v1/usage", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+testToken)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != 200 || bytes.Contains(b, []byte(`"org:`)) {
			t.Fatalf("batch: %d %s", res.StatusCode, b)
		}
	}
	budget := func() map[string]any {
		res, err := http.Get("http://" + r.http + "/stats")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var st struct {
			OrgWrites []map[string]any `json:"org_writes"`
		}
		if err := json.NewDecoder(res.Body).Decode(&st); err != nil {
			t.Fatal(err)
		}
		for _, o := range st.OrgWrites {
			if o["org"] == "org_1" {
				return o
			}
		}
		return nil
	}
	post(`{"volumes":[{"id":"w1","org":"org_1","org_write_ops":7},{"id":"w2","org":"org_1","org_write_ops":7}]}`)
	if b := budget(); b == nil || b["ops_per_s_limit"].(float64) != 7 || b["override"] != true {
		t.Fatalf("org_1's budget after the batch: %v", b)
	}
	post(`{"volumes":[{"id":"w1","org":"org_1","org_write_ops":0}]}`)
	if b := budget(); b == nil || b["ops_per_s_limit"].(float64) == 7 || b["override"] != false {
		t.Fatalf("org_1's budget after clearing it: %v", b)
	}
}
