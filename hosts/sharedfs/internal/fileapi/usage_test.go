package fileapi

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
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
	if x := r.do("PUT", "uv", "quota", url.Values{"max_bytes": {"0"}}, nil); x.status != 200 {
		t.Fatalf("clear quota: %d %s", x.status, x.body)
	}
	x = r.do("GET", "uv", "usage", nil, nil)
	if x.status != 200 || x.json(t)["max"] != nil {
		t.Fatalf("usage after clear: %d %s", x.status, x.body)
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
