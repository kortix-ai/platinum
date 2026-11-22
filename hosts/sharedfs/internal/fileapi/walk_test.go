package fileapi

import (
	"fmt"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// walkLess: a before b in walk order (parents first, then name order).
func walkLess(a, b string) bool {
	pa, pb := strings.Split(strings.TrimPrefix(a, "/"), "/"), strings.Split(strings.TrimPrefix(b, "/"), "/")
	for i := 0; i < len(pa) && i < len(pb); i++ {
		if pa[i] != pb[i] {
			return pa[i] < pb[i]
		}
	}
	return len(pa) < len(pb)
}

// page lists one page of a recursive listing.
func (r *rig) page(vol, path, at, cursor string, limit int) ([]string, string, string) {
	r.t.Helper()
	q := url.Values{"path": {path}, "recursive": {"1"}, "limit": {fmt.Sprint(limit)}}
	if at != "" {
		q.Set("at", at)
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	x := r.do("GET", vol, "list", q, nil)
	if x.status != 200 {
		r.t.Fatalf("list page: %d %s", x.status, x.body)
	}
	m := x.json(r.t)
	var ps []string
	for _, e := range m["entries"].([]any) {
		ps = append(ps, e.(map[string]any)["path"].(string))
	}
	nx, _ := m["next_cursor"].(string)
	st, _ := m["stamp"].(string)
	if len(ps) > limit {
		r.t.Fatalf("page of %d entries past limit %d", len(ps), limit)
	}
	return ps, nx, st
}

// pageAll pages a whole recursive listing.
func (r *rig) pageAll(vol, path, at string, limit int, each func()) []string {
	var all []string
	cur := ""
	for n := 0; ; n++ {
		ps, nx, _ := r.page(vol, path, at, cur, limit)
		all = append(all, ps...)
		if each != nil {
			each()
		}
		if nx == "" {
			return all
		}
		if n > 100_000 {
			r.t.Fatal("the walk does not end")
		}
		cur = nx
	}
}

// buildTree writes files and folders (nested, empty, wide) in parallel.
func buildTree(r *rig, vol string, n int) {
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16)
	for i := 0; i < n; i++ {
		wg.Add(1)
		sem <- struct{}{}
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			p := fmt.Sprintf("/d%d/e%d/f%04d.txt", i%7, i%13, i)
			if i%50 == 0 {
				p = fmt.Sprintf("/deep/%s/x%d", strings.Repeat("a/", i%9+1), i)
			}
			if x := r.put(vol, p, []byte("x"), nil); x.status/100 != 2 {
				r.t.Errorf("put %s: %d %s", p, x.status, x.body)
			}
		}(i)
	}
	wg.Wait()
	for _, d := range []string{"/empty", "/d0/empty", "/zz/empty/again"} {
		if x := r.do("POST", vol, "mkdir", url.Values{"path": {d}}, nil); x.status/100 != 2 {
			r.t.Fatalf("mkdir %s: %d", d, x.status)
		}
	}
}

func TestRecursiveListingPages(t *testing.T) {
	r := newRig(t)
	buildTree(r, "vw", 3000)
	at := r.do("GET", "vw", "head", nil, nil).json(t)["stamp"].(string)
	whole := r.do("GET", "vw", "list", url.Values{"recursive": {"1"}, "at": {at}}, nil).json(t)
	var want []string
	for _, e := range whole["entries"].([]any) {
		want = append(want, e.(map[string]any)["path"].(string))
	}
	if len(want) < 3000 {
		t.Fatalf("whole listing: %d entries", len(want))
	}
	for i := 1; i < len(want); i++ {
		if !walkLess(want[i-1], want[i]) {
			t.Fatalf("not in walk order: %s then %s", want[i-1], want[i])
		}
	}
	for _, limit := range []int{1, 7, 500, 1000, len(want), 10_000} {
		got := r.pageAll("vw", "/", at, limit, nil)
		if strings.Join(got, "\n") != strings.Join(want, "\n") {
			t.Fatalf("limit %d: %d entries, want %d", limit, len(got), len(want))
		}
	}
	// a subfolder pages the same way, paths in full
	sub := r.pageAll("vw", "/deep", at, 3, nil)
	var wsub []string
	for _, p := range want {
		if strings.HasPrefix(p, "/deep/") {
			wsub = append(wsub, p)
		}
	}
	if strings.Join(sub, "\n") != strings.Join(wsub, "\n") {
		t.Fatalf("/deep: %v, want %v", sub, wsub)
	}
	// the last page ends the listing exactly: no empty page after it
	ps, nx, _ := r.page("vw", "/", at, "", len(want))
	if len(ps) != len(want) || nx != "" {
		t.Fatalf("one exact page: %d entries, cursor %q", len(ps), nx)
	}
}

func TestRecursiveCursorReuse(t *testing.T) {
	r := newRig(t)
	buildTree(r, "vr", 400)
	at := r.do("GET", "vr", "head", nil, nil).json(t)["stamp"].(string)
	_, c1, _ := r.page("vr", "/", at, "", 100)
	a, a2, _ := r.page("vr", "/", at, c1, 100)
	r.put("vr", "/d3/e3/new-after.txt", []byte("y"), nil)
	b, b2, _ := r.page("vr", "/", at, c1, 100)
	if strings.Join(a, ",") != strings.Join(b, ",") || a2 != b2 {
		t.Fatal("the same cursor at the same stamp gave another page")
	}
	// bad cursors are refused, not read as "from the start"
	for _, c := range []string{"garbage", "w1.!!", "w1.", "d3", "w1." + "Li4"} {
		q := url.Values{"recursive": {"1"}, "limit": {"10"}, "cursor": {c}}
		if x := r.do("GET", "vr", "list", q, nil); x.status != 400 {
			t.Fatalf("cursor %q: %d %s", c, x.status, x.body)
		}
	}
	// without limit: the whole tree or 413, as before
	if x := r.do("GET", "vr", "list", url.Values{"recursive": {"1"}, "max": {"10"}}, nil); x.status != 413 {
		t.Fatalf("max past the tree: %d", x.status)
	}
}

// Live paging (a new read point per page) while files and folders are
// created and removed: every path present for the whole walk comes back
// exactly once, no path twice, and the walk only moves forward.
func TestRecursiveListingUnderChurn(t *testing.T) {
	r := newRig(t)
	buildTree(r, "vc", 2000)
	stable := map[string]bool{}
	for _, p := range r.pageAll("vc", "/", "", 10_000, nil) {
		stable[p] = true
	}
	stop := make(chan struct{})
	var churn atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				// new names all over the order, then gone again
				p := fmt.Sprintf("/d%d/e%d/churn-%d-%d/f", i%7, i%13, w, i)
				r.put("vc", p, []byte("c"), nil)
				r.do("DELETE", "vc", "file", url.Values{"path": {p[:strings.LastIndex(p, "/")]}, "recursive": {"1"}}, nil)
				r.put("vc", fmt.Sprintf("/a-%d-%d.txt", w, i), []byte("c"), nil)
				churn.Add(1)
			}
		}(w)
	}
	got := r.pageAll("vc", "/", "", 37, nil)
	close(stop)
	wg.Wait()
	if churn.Load() < 20 {
		t.Fatalf("too little churn during the walk: %d", churn.Load())
	}
	seen := map[string]bool{}
	for i, p := range got {
		if seen[p] {
			t.Fatalf("%s listed twice", p)
		}
		seen[p] = true
		if i > 0 && !walkLess(got[i-1], p) {
			t.Fatalf("walk went back: %s then %s", got[i-1], p)
		}
	}
	for p := range stable {
		if !seen[p] {
			t.Fatalf("%s (present for the whole walk) missing", p)
		}
	}
	t.Logf("%d entries, %d stable, %d churn rounds", len(got), len(stable), churn.Load())
}
