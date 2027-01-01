package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// fakeReports answers batched reports the way the control plane does: one
// answer per item, in order, per kind.
type fakeReports struct {
	mu     sync.Mutex
	sends  []map[string]any
	status func(kind string, item any) int // nil: 200
	whole  error
	delay  time.Duration
}

func (f *fakeReports) post(_ context.Context, body map[string]any, out any) error {
	time.Sleep(f.delay)
	f.mu.Lock()
	f.sends = append(f.sends, body)
	status, whole := f.status, f.whole
	f.mu.Unlock()
	if whole != nil {
		return whole
	}
	ans := map[string][]map[string]any{}
	for k, v := range body {
		for _, it := range v.([]any) {
			st := 200
			if status != nil {
				st = status(k, it)
			}
			ans[k] = append(ans[k], map[string]any{"status": st, "code": fmt.Sprint(st)})
		}
	}
	b, _ := json.Marshal(ans)
	return json.Unmarshal(b, out)
}

func (f *fakeReports) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.sends)
}

// Reports queued together from many callers go in one request, each
// answered with its own item's status.
func TestVolReportsBatchEveryCaller(t *testing.T) {
	f := &fakeReports{status: func(kind string, it any) int {
		if m, ok := it.(map[string]any); ok && m["commitId"] == "vc_bad" {
			return 409
		}
		return 200
	}}
	r := &volReporter{post: f.post}
	ctx := context.Background()
	var wg sync.WaitGroup
	errs := make([]error, 12)
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := fmt.Sprintf("vc_%d", i)
			if i == 7 {
				id = "vc_bad"
			}
			switch i % 3 {
			case 0:
				errs[i] = r.do(ctx, volReportMeta, map[string]any{"commitId": id}, 0, 50*time.Millisecond)
			case 1:
				errs[i] = r.do(ctx, volReportFlushed, map[string]any{"commitId": id, "shas": []string{"a"}}, 1, 50*time.Millisecond)
			default:
				errs[i] = r.do(ctx, volReportStored, map[string]any{"volumeId": "vol_1", "upload": id}, 0, 50*time.Millisecond)
			}
		}(i)
	}
	wg.Wait()
	if n := f.count(); n != 1 {
		t.Fatalf("12 reports queued within one linger went in %d requests", n)
	}
	for i, err := range errs {
		var he *httpStatusError
		if i == 7 {
			if !errors.As(err, &he) || he.status != 409 {
				t.Fatalf("item 7 should carry its own 409: %v", err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("item %d: %v", i, err)
		}
	}
}

// A request that fails fails every item it carried (each caller retries as it
// did), and the next send carries what was queued meanwhile.
func TestVolReportsWholeFailure(t *testing.T) {
	f := &fakeReports{whole: errors.New("connection reset")}
	r := &volReporter{post: f.post}
	err := r.do(context.Background(), volReportMeta, map[string]any{"commitId": "vc_1"}, 0, 0)
	if err == nil || errors.Is(err, errVolReportsGone) {
		t.Fatalf("want the transport error, got %v", err)
	}
}

// A control plane without the route (rolled back): every item of that send
// falls back to its own route, and the batched reports turn off.
func TestVolReportsRouteGone(t *testing.T) {
	f := &fakeReports{whole: &httpStatusError{status: http.StatusNotFound, body: `{"error":"Not Found"}`}}
	r := &volReporter{post: f.post}
	vold.SetCPLacksReports()
	// Turned on by a commit answer, as a new control plane's would.
	setReports(t, true)
	errs, err := r.doMany(context.Background(), volReportFlushed, []any{1, 2}, []int{1, 1}, 0)
	if !errors.Is(err, errVolReportsGone) || errs != nil {
		t.Fatalf("want errVolReportsGone, got %v %v", errs, err)
	}
	if vold.CPTakesReports() {
		t.Fatal("a 404 of the route must turn batched reports off")
	}
}

// A caller that gave up before its item was sent is not sent.
func TestVolReportsDropsAbandoned(t *testing.T) {
	f := &fakeReports{}
	r := &volReporter{post: f.post}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if err := r.do(ctx, volReportMeta, map[string]any{"commitId": "vc_1"}, 0, time.Second); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("want the caller's deadline, got %v", err)
	}
	if err := r.do(context.Background(), volReportMeta, map[string]any{"commitId": "vc_2"}, 0, 0); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.sends {
		for _, it := range s["metaFlushed"].([]any) {
			if it.(map[string]any)["commitId"] == "vc_1" {
				t.Fatal("an abandoned item was sent")
			}
		}
	}
}

// While volReportInFlight sends are out, what is queued waits, and goes in
// one request when a slot frees.
func TestVolReportsInFlightBound(t *testing.T) {
	f := &fakeReports{delay: 100 * time.Millisecond}
	r := &volReporter{post: f.post}
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_ = r.do(context.Background(), volReportMeta, map[string]any{"commitId": fmt.Sprint(i)}, 0, 0)
		}(i)
		time.Sleep(5 * time.Millisecond)
	}
	wg.Wait()
	if n := f.count(); n > 4 {
		t.Fatalf("10 reports in %d requests: what queued behind the sends in flight should have gone together", n)
	}
}

func setReports(t *testing.T, on bool) {
	t.Helper()
	vold.NoteAckPolicy(&vold.AckPolicy{Reports: on})
	t.Cleanup(func() { vold.NoteAckPolicy(&vold.AckPolicy{}) })
}
