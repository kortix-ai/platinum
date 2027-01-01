package client2

import (
	"context"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strconv"
	"testing"
)

// TestGetBodyOneBuffer: a chunk GET reads its body into one buffer of its
// Content-Length, not one doubled up to 1 MiB (eight allocations, about 2x
// the bytes).
func TestGetBodyOneBuffer(t *testing.T) {
	body := make([]byte, 1<<20)
	rand.Read(body)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(body))) // as metad's GET /chunk does
		w.Write(body)
	}))
	defer srv.Close()
	st := newStore(srv.URL, "v", "", "id")
	get := func() {
		b, code, err := st.getFrom(context.Background(), srv.URL, "/chunk/x")
		if err != nil || code != 200 || len(b) != len(body) {
			t.Fatalf("get: %v %d %d", err, code, len(b))
		}
	}
	get() // warm the connection
	const n = 20
	var m0, m1 runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&m0)
	for i := 0; i < n; i++ {
		get()
	}
	runtime.ReadMemStats(&m1)
	per := float64(m1.TotalAlloc-m0.TotalAlloc) / n
	t.Logf("%.0f bytes allocated per 1 MiB GET", per)
	if per > 1.5*float64(len(body)) {
		t.Fatalf("%.0f bytes allocated per 1 MiB GET, want about one body (%d)", per, len(body))
	}
}
