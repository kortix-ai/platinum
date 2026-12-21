package fileapi

import (
	"fmt"
	"net/url"
	"strings"
	"sync"
	"testing"
)

// Writes of one name at once, each one possibly replaced by another before
// its reply is built, and (del) a third party deleting the name meanwhile:
// every write answers 201 with its own version and size, never "not found".
func putRace(t *testing.T, del bool) {
	r := newRig(t)
	r.put("v", "/warm", nil, nil)
	for round := 0; round < 10; round++ {
		name := fmt.Sprintf("/f%d", round)
		stop := make(chan struct{})
		var dels sync.WaitGroup
		if del {
			dels.Add(1)
			go func() {
				defer dels.Done()
				for {
					select {
					case <-stop:
						return
					default:
					}
					if x := r.do("DELETE", "v", "file", url.Values{"path": {name}}, nil); x.status != 200 && x.status != 404 {
						t.Errorf("delete %s: %d %s", name, x.status, x.body)
						return
					}
				}
			}()
		}
		var mu sync.Mutex
		sizeOf := map[string]int{} // fp -> bytes sent
		var wg sync.WaitGroup
		for i := 0; i < 8; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				b := strings.Repeat(fmt.Sprint(i), 1+i*3000) // inline and chunked bodies
				x := r.put("v", name, []byte(b), nil)
				if x.status != 201 {
					t.Errorf("%s: %d %s", name, x.status, x.body)
					return
				}
				e := x.json(t)["entry"].(map[string]any)
				fp, _ := e["fp"].(string)
				if int(e["size"].(float64)) != len(b) || e["path"] != name || fp == "" {
					t.Errorf("%s: sent %d bytes, answered %v", name, len(b), e)
					return
				}
				mu.Lock()
				defer mu.Unlock()
				if _, dup := sizeOf[fp]; dup {
					t.Errorf("%s: two writes answered the same version %s", name, fp)
				}
				sizeOf[fp] = len(b)
			}()
		}
		wg.Wait()
		close(stop)
		dels.Wait()
		g := r.do("GET", "v", "stat", url.Values{"path": {name}}, nil)
		if del {
			continue
		}
		if g.status != 200 {
			t.Fatalf("%s after the writes: %d", name, g.status)
		}
		e := g.json(t)["entry"].(map[string]any)
		if n, ok := sizeOf[e["fp"].(string)]; !ok || n != int(e["size"].(float64)) {
			t.Fatalf("%s: the file left (%v) is no write's answer %v", name, e, sizeOf)
		}
	}
}

func TestPutReplacedAtOnceAnswersOwnWrite(t *testing.T) { putRace(t, false) }

func TestPutReplacedWhileDeletedAnswersOwnWrite(t *testing.T) { putRace(t, true) }

// A write nobody races answers what a stat of the name then says.
func TestPutUncontendedAnswersTheFile(t *testing.T) {
	r := newRig(t)
	for _, n := range []int{0, 5, 9000, 300000} {
		b := []byte(strings.Repeat("x", n))
		x := r.put("v", "/a/one", b, url.Values{"mtime_ms": {"1700000000123"}, "mode": {"600"}})
		if x.status != 201 {
			t.Fatalf("%d bytes: %d %s", n, x.status, x.body)
		}
		got := x.json(t)["entry"].(map[string]any)
		want := r.do("GET", "v", "stat", url.Values{"path": {"/a/one"}}, nil).json(t)["entry"].(map[string]any)
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("%d bytes: answered %v, stat says %v", n, got, want)
		}
		if int(got["size"].(float64)) != n {
			t.Fatalf("%d bytes: answered size %v", n, got["size"])
		}
	}
}
