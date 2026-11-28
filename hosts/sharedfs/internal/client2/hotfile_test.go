package client2

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Many writers (3 clients x 8 sandboxes) append records to one log through
// O_APPEND + close, while one client's append answers are dropped now and
// then (outcome unknown: resent with the same id). Every acknowledged record
// is in the file exactly once, intact, each writer's records in its own
// order; and closes on one client share rounds (fewer requests than closes).
// The log passes the inline limit on the way: metad refuses (EFBIG) and the
// clients publish the rest themselves, under the same guarantees.
func TestAppendManyWritersExactlyOnce(t *testing.T) {
	_, _, mk := realPair(t, func(c *metad.Config) {})
	// h2's timeout is set before Start: the client's loops read it from then on.
	cs := []*Client{mk("h0"), mk("h1"), mkWith(t, mk, "h2", func(c *Config) { c.ReqTimeout = 400 * time.Millisecond })}
	f, _, e := cs[0].Create(wire2.RootIno, "log", 0o644, false, false)
	if e != 0 {
		t.Fatal(e)
	}
	ino := f.Ino
	f.Close()
	const per = 40
	var mu sync.Mutex
	acked := map[string]bool{}
	unknown := map[string]bool{}
	stop := make(chan struct{})
	go func() { // drop 6 of h2's answers, one at a time
		for n := 0; n < 6; {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				if !cs[2].testDropPublish.Load() {
					cs[2].testDropPublish.Store(true)
					n++
				}
			}
		}
	}()
	var wg sync.WaitGroup
	for ci, c := range cs {
		for w := 0; w < 8; w++ {
			wg.Add(1)
			go func(c *Client, tag string) {
				defer wg.Done()
				for i := 0; i < per; i++ {
					time.Sleep(10 * time.Millisecond)
					rec := fmt.Sprintf("%s.%03d;", tag, i)
					f, e := c.OpenIno(ino, true)
					if e != 0 {
						t.Errorf("open: %v", e)
						return
					}
					e = f.Append([]byte(rec))
					e2 := f.Close()
					mu.Lock()
					if e == 0 && e2 == 0 {
						acked[rec] = true
					} else {
						unknown[rec] = true
					}
					mu.Unlock()
				}
			}(c, fmt.Sprintf("c%dw%d", ci, w))
		}
	}
	wg.Wait()
	close(stop)
	cs[2].testDropPublish.Store(false)
	// whatever was left pending after an unknown outcome goes out now
	for _, c := range cs {
		f, _ := c.OpenIno(ino, true)
		f.Close()
	}
	r := mk("reader")
	rf, e := r.OpenIno(ino, false)
	if e != 0 {
		t.Fatal(e)
	}
	b, _, _ := rf.ReadAll()
	rf.Close()
	recs := strings.Split(strings.TrimSuffix(string(b), ";"), ";")
	count := map[string]int{}
	last := map[string]int{}
	for _, x := range recs {
		count[x+";"]++
		var tag string
		var i int
		if n, _ := fmt.Sscanf(strings.Replace(x, ".", " ", 1), "%s %d", &tag, &i); n != 2 {
			t.Fatalf("torn record %q", x)
		}
		if p, ok := last[tag]; ok && i <= p {
			t.Fatalf("%s: record %d after %d", tag, i, p)
		}
		last[tag] = i
	}
	for rec := range acked {
		if count[rec] != 1 {
			t.Fatalf("acked record %s present %d times", rec, count[rec])
		}
	}
	for rec, n := range count {
		if n > 1 {
			t.Fatalf("record %s present %d times", rec, n)
		}
		if !acked[rec] && !unknown[rec] {
			t.Fatalf("record %s never written", rec)
		}
	}
	closes := int64(3 * 8 * per)
	var rounds, fb int64
	for _, c := range cs {
		rounds += c.stats.appendRounds.Load()
		fb += c.stats.appendFallback.Load()
	}
	t.Logf("%d bytes, %d records (%d acked, %d unknown); %d closes in %d append rounds, %d fell back to publish", len(b), len(recs), len(acked), len(unknown), closes, rounds, fb)
	if rounds >= closes {
		t.Fatalf("no round sharing: %d rounds for %d closes", rounds, closes)
	}
}

// Writers on several mounts append + fsync to one file past the inline
// limit and across a chunk boundary: metad places every append (no client
// falls back to a whole-file publish, which serialised on the version), and
// every acknowledged record is in the file once, whole.
func TestAppendFsyncChunkedFile(t *testing.T) {
	_, _, mk := realPair(t, nil)
	c0 := mk("init")
	f, _, e := c0.Create(wire2.RootIno, "log", 0o644, false, false)
	if e != 0 {
		t.Fatal(e)
	}
	ino := f.Ino
	const pre = wire2.ChunkSize - 20<<10 // the appends cross into the second chunk
	if e := f.WriteAt([]byte(strings.Repeat("p", pre)), 0); e != 0 {
		t.Fatal(e)
	}
	if e := f.Close(); e != 0 {
		t.Fatal(e)
	}
	if rf, e := mk("pre").OpenIno(ino, false); e != 0 || rf.Size() != pre {
		t.Fatalf("after the first write: %v size %d", e, rf.Size())
	}
	const mounts, per, pad = 8, 20, 500
	var wg sync.WaitGroup
	var cs []*Client
	for m := 0; m < mounts; m++ {
		c := mk(fmt.Sprintf("m%d", m))
		cs = append(cs, c)
		wg.Add(1)
		go func(c *Client, m int) {
			defer wg.Done()
			f, e := c.OpenIno(ino, true)
			if e != 0 {
				t.Error(e)
				return
			}
			defer f.Close()
			for i := 0; i < per; i++ {
				rec := fmt.Sprintf("m%02d.%03d%s\n", m, i, strings.Repeat("x", pad))
				if e := f.Append([]byte(rec)); e != 0 {
					t.Errorf("append: %v", e)
					return
				}
				if e := f.Fsync(); e != 0 {
					t.Errorf("fsync: %v", e)
					return
				}
			}
		}(c, m)
	}
	wg.Wait()
	var fb int64
	for _, c := range cs {
		fb += c.stats.appendFallback.Load()
	}
	if fb != 0 {
		t.Fatalf("%d append rounds fell back to a publish", fb)
	}
	rf, e := mk("reader").OpenIno(ino, false)
	if e != 0 {
		t.Fatal(e)
	}
	b, _, _ := rf.ReadAll()
	rf.Close()
	if len(b) != pre+mounts*per*(pad+8) || strings.Count(string(b[:pre]), "p") != pre {
		t.Fatalf("file is %d bytes, want %d", len(b), pre+mounts*per*(pad+8))
	}
	seen := map[string]bool{}
	last := map[string]int{}
	for _, l := range strings.Split(strings.TrimSuffix(string(b[pre:]), "\n"), "\n") {
		var m, i int
		if len(l) != pad+7 || strings.Trim(l[7:], "x") != "" {
			t.Fatalf("torn record %.20q (%d bytes)", l, len(l))
		}
		if n, _ := fmt.Sscanf(l[:7], "m%02d.%03d", &m, &i); n != 2 || seen[l[:7]] {
			t.Fatalf("bad or doubled record %q", l[:7])
		}
		seen[l[:7]] = true
		if p, ok := last[l[:3]]; ok && i <= p {
			t.Fatalf("%s: record %d after %d", l[:3], i, p)
		}
		last[l[:3]] = i
	}
}
