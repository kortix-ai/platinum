package client2

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Appends (O_APPEND rounds, OAppend) from clients whose metad restarts every
// few hundred ms and whose connections drop in between: every append the
// writer saw acknowledged is in the file exactly once, none twice (a resend
// after the restart finds the first copy's idempotency record), each
// writer's records in order.
func TestAppendAcrossMetadRestartsExactlyOnce(t *testing.T) {
	e := newCasEnv(t)
	a := e.client("A", "", true, 2*time.Second)
	b := e.client("B", "", true, 2*time.Second)
	f, _, errno := a.Create(wire2.RootIno, "log", 0o644, false, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	ino := f.Ino
	f.Close()
	var mu sync.Mutex
	acked, unknown := map[string]bool{}, map[string]bool{}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for ci, c := range []*Client{a, b} {
		for w := 0; w < 4; w++ {
			wg.Add(1)
			go func(c *Client, tag string) {
				defer wg.Done()
				for i := 0; ; i++ {
					select {
					case <-stop:
						return
					default:
					}
					rec := fmt.Sprintf("%s.%04d;", tag, i)
					f, e := c.OpenIno(ino, true)
					if e != 0 {
						time.Sleep(20 * time.Millisecond)
						continue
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
					time.Sleep(5 * time.Millisecond)
				}
			}(c, fmt.Sprintf("c%dw%d", ci, w))
		}
	}
	for r := 0; r < 8; r++ {
		time.Sleep(250 * time.Millisecond)
		if r%2 == 0 {
			e.restart()
		} else {
			e.pops.Reset()
			e.phtp.Reset()
		}
	}
	close(stop)
	wg.Wait()
	for _, c := range []*Client{a, b} { // pending bytes after unknown outcomes go out now
		if f, e := c.OpenIno(ino, true); e == 0 {
			f.Close()
		}
	}
	rf, errno := a.OpenIno(ino, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	data, _, _ := rf.ReadAll()
	rf.Close()
	count, last := map[string]int{}, map[string]int{}
	for _, x := range strings.Split(strings.TrimSuffix(string(data), ";"), ";") {
		if x == "" {
			continue
		}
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
	for rec, n := range count {
		if n > 1 {
			t.Fatalf("record %s present %d times", rec, n)
		}
		if !acked[rec] && !unknown[rec] {
			t.Fatalf("record %s never written", rec)
		}
	}
	missing := 0
	for rec := range acked {
		if count[rec] != 1 {
			missing++
			t.Errorf("acked record %s present %d times", rec, count[rec])
		}
	}
	t.Logf("%d bytes, %d acked, %d unknown, %d acked missing", len(data), len(acked), len(unknown), missing)
	if len(acked) < 50 {
		t.Fatalf("only %d acked appends", len(acked))
	}
}
