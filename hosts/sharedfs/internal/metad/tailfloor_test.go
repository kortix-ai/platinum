package metad

import (
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A volume idle past the GC horizon has its whole log trimmed and its log
// floor above its head. A tailer started on it (a mount subscribing) sits at
// the head: it missed nothing. It must wait on the head like any idle
// tailer, deliver the next write as an event (no resync), and exit once its
// subscriber is gone. It answered errLogTrimmed instead, restarted at the
// same head and read again, in a tight loop that never reached the idle
// exit: two such tailers on a prod metad ran ~1,000 FDB transactions a
// second for hours with no subscriber left.
func TestTailAtHeadBelowFloorWaits(t *testing.T) {
	old := tailIdle
	tailIdle = 300 * time.Millisecond
	defer func() { tailIdle = old }()
	e := newEnv(t, nil)
	w := e.dial("tf", "W", false, "")
	for i := 0; i < 20; i++ {
		w.ok(create(root, fmt.Sprintf("x%d", i)))
	}
	head := volHead(t, e, "tf")
	// the store moves on (other volumes); the GC horizon passes the idle
	// volume's head and its trim takes the whole log
	o := e.dial("other", "O", false, "")
	for i := 0; i < 5; i++ {
		o.ok(create(root, fmt.Sprintf("o%d", i)))
	}
	cut := volHead(t, e, "other")
	if compareStamp(cut, head) <= 0 {
		t.Fatalf("cutoff %x not above the head %x", cut, head)
	}
	defer func(r time.Duration) { OpRetain = r }(OpRetain)
	OpRetain = 0
	if n, err := TrimLog(e.kv, e.prefix, "tf", cut); err != nil || n < 20 {
		t.Fatalf("trim %d %v", n, err)
	}
	v, _, _ := e.s.volume("tf", false)
	if fl := v.logFloor(); compareStamp(fl, head) <= 0 {
		t.Fatalf("floor %x not above the head %x", fl, head)
	}

	// a reader at the head is current: no error, and it moves past the floor
	if _, next, _, err := readLog(e.kv, v.k, head, tailBatch); err != nil || compareStamp(next, cut) < 0 {
		t.Fatalf("readLog at the head below the floor: next=%x err=%v", next, err)
	}

	s := e.dial("tf", "S", true, stampHex(head))
	tl := v.tail.Load()
	if tl == nil {
		t.Fatal("no tailer")
	}
	time.Sleep(200 * time.Millisecond)
	r0 := tl.reads.Load()
	time.Sleep(time.Second)
	// an idle tailer reads once per head change or 2 s wait; the loop read
	// thousands of times a second
	if n := tl.reads.Load() - r0; n > 5 {
		t.Fatalf("idle tailer read the log %d times in 1 s", n)
	}

	w.ok(create(root, "after"))
	select {
	case r := <-s.rsync:
		t.Fatalf("resync %+v instead of the event", r)
	case ev := <-s.evs:
		if ev.Kind != wire2.EvCreate || ev.Name != "after" {
			t.Fatalf("got %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no event after the write")
	}

	s.nc.Close()
	deadline := time.Now().Add(10 * time.Second)
	for v.tail.Load() != nil {
		if time.Now().After(deadline) {
			t.Fatal("the tailer outlived its subscriber")
		}
		time.Sleep(50 * time.Millisecond)
	}
}
