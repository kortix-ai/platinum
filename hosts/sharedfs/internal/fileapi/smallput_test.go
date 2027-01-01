package fileapi

import (
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A small PUT of a new name is one change of the volume: mounts hear of the
// file once, under its own name, with its bytes, and of no temporary one.
// A replacement still goes by a temporary name and a rename.
func TestSmallNewPutIsOneChange(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	var evs []wire2.Event
	r.mount("v", "h1", func(es []wire2.Event) { mu.Lock(); evs = append(evs, es...); mu.Unlock() })
	got := func(name string) (n int, seen []string, size int64) {
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
			mu.Lock()
			n, seen, size = 0, nil, 0
			for _, e := range evs {
				seen = append(seen, e.Kind+":"+e.Name+">"+e.Name2)
				if e.Name == name || e.Name2 == name {
					n++
					if e.Inode != nil {
						size = e.Inode.Size
					}
				}
			}
			mu.Unlock()
			if n > 0 {
				return
			}
		}
		return
	}
	body := randBytes(wire2.InlineMax)
	p := r.put("v", "/a", body, url.Values{"mode": {"600"}, "mtime_ms": {"1700000000000"}})
	if p.status != 201 {
		t.Fatalf("put: %d %s", p.status, p.body)
	}
	n, seen, size := got("a")
	if len(seen) != 1 || n != 1 || size != int64(len(body)) {
		t.Fatalf("the mount heard %v (size %d), want one create of a with its bytes", seen, size)
	}
	e := p.json(t)["entry"].(map[string]any)
	s := r.do("GET", "v", "stat", url.Values{"path": {"/a"}}, nil).json(t)["entry"].(map[string]any)
	for _, k := range []string{"fp", "size", "mtime", "mode", "ino", "ver"} {
		if fmt.Sprint(e[k]) != fmt.Sprint(s[k]) {
			t.Errorf("%s: the reply says %v, a stat %v", k, e[k], s[k])
		}
	}
	if fmt.Sprint(e["mode"]) != fmt.Sprint(0o600) || e["mtime"].(float64) != 1700000000000 {
		t.Errorf("mode %v mtime %v", e["mode"], e["mtime"])
	}
	if g := r.do("GET", "v", "read", url.Values{"path": {"/a"}}, nil); !bytes.Equal(g.body, body) {
		t.Fatal("the file holds other bytes")
	}
	// the fingerprint it answered is the file's: a conditional write takes it
	if x := r.put("v", "/a", []byte("two"), url.Values{"if": {e["fp"].(string)}}); x.status != 201 {
		t.Fatalf("if=<the put's fp>: %d %s", x.status, x.body)
	}
	if g := r.do("GET", "v", "read", url.Values{"path": {"/a"}}, nil); string(g.body) != "two" {
		t.Fatalf("after the replacement: %q", g.body)
	}
}

// Writers of one new name at once: with if=absent exactly one lands; without
// a condition the file is one of them, whole. (A write replaced before its
// reply is read back answers 404: the same for a rename, not checked here.)
func TestSmallNewPutRace(t *testing.T) {
	r := newRig(t)
	r.put("v", "/warm", nil, nil)
	for round := 0; round < 20; round++ {
		for _, cond := range []string{"absent", ""} {
			name := fmt.Sprintf("/f%d%s", round, cond)
			var wg sync.WaitGroup
			var mu sync.Mutex
			var won, sent []string
			for i := 0; i < 8; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					b := strings.Repeat(fmt.Sprint(i), 1000+i*900) // inline and chunked sizes
					q := url.Values{}
					if cond != "" {
						q.Set("if", cond)
					}
					x := r.put("v", name, []byte(b), q)
					mu.Lock()
					defer mu.Unlock()
					sent = append(sent, b)
					if x.status == 201 {
						won = append(won, b)
					} else if cond == "" && x.status != 404 || cond != "" && x.status != 412 {
						t.Errorf("%s: %d %s", name, x.status, x.body)
					}
				}()
			}
			wg.Wait()
			if len(won) == 0 || cond == "absent" && len(won) != 1 {
				t.Fatalf("%s: %d writes acknowledged", name, len(won))
			}
			g := string(r.do("GET", "v", "read", url.Values{"path": {name}}, nil).body)
			ok := false
			if cond == "absent" {
				sent = won
			}
			for _, w := range sent {
				ok = ok || g == w
			}
			if !ok {
				t.Fatalf("%s holds %d bytes that are no write's", name, len(g))
			}
		}
	}
	for n := range entries(t, r.do("GET", "v", "list", url.Values{"path": {"/"}}, nil).json(t)) {
		if strings.Contains(n, tmpPrefix) {
			t.Errorf("left behind: %s", n)
		}
	}
}

// A small body cut short makes no file.
func TestSmallNewPutCutShort(t *testing.T) {
	r := newRig(t)
	r.put("v", "/warm", nil, nil)
	nc, err := net.Dial("tcp", r.srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(nc, "PUT /v1/volumes/v/file?path=/cut HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\nContent-Length: 4000\r\n\r\npart", testToken)
	nc.(*net.TCPConn).CloseWrite()
	nc.SetReadDeadline(time.Now().Add(5 * time.Second))
	b, _ := io.ReadAll(nc)
	nc.Close()
	if strings.HasPrefix(string(b), "HTTP/1.1 2") {
		t.Fatalf("a cut body was taken: %s", b)
	}
	if g := r.do("GET", "v", "stat", url.Values{"path": {"/cut"}}, nil); g.status != http.StatusNotFound {
		t.Fatalf("stat after a cut body: %d %s", g.status, g.body)
	}
}

// At a full quota a small new file is refused and nothing is left.
func TestSmallNewPutOverQuota(t *testing.T) {
	r := newRig(t)
	req, _ := http.NewRequest("POST", r.srv.URL+"/v1/usage", strings.NewReader(`{"volumes":[{"id":"q","org":"org_1","max_bytes":0}]}`))
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if x := r.put("q", "/f", randBytes(4096), nil); x.status != 507 {
		t.Fatalf("put at a 0 quota: %d %s", x.status, x.body)
	}
	if m := r.do("GET", "q", "list", url.Values{"path": {"/"}}, nil).json(t); len(m["entries"].([]any)) != 0 {
		t.Fatalf("left behind: %v", m["entries"])
	}
}
