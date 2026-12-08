package metad

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// After a read that found events the tailer pauses (tailPoll) before reading
// again. A commit through this metad during that pause has a writer blocked
// until its own event arrives on the stream (the client's settle). The
// pause ignored the kick, so every such write waited out the rest of the
// pause plus a head check: about 1 ms of a 3 ms shared-mode create on FDB.
// The kick must end the pause.
func TestTailKickEndsPollPause(t *testing.T) {
	if tailPollOff {
		t.Skip("SFS_TAIL_POLL_OFF set: no pause")
	}
	old := tailPoll
	tailPoll = 5 * time.Second
	defer func() { tailPoll = old }()
	e := newEnv(t, nil)
	w := e.dial("tk", "W", false, "")
	w.ok(create(root, "warm"))
	s := e.dial("tk", "S", true, stampHex(volHead(t, e, "tk")))
	next := func(name string, within time.Duration) {
		t.Helper()
		select {
		case ev := <-s.evs:
			if ev.Kind != wire2.EvCreate || ev.Name != name {
				t.Fatalf("got %+v, want create %s", ev, name)
			}
		case <-time.After(within):
			t.Fatalf("event for %s not delivered within %v", name, within)
		}
	}
	// the first event: the tailer then sits in its poll pause
	w.ok(create(root, "a"))
	next("a", 2*time.Second)
	for _, n := range []string{"b", "c", "d"} {
		t0 := time.Now()
		w.ok(create(root, n))
		next(n, time.Second)
		if d := time.Since(t0); d > time.Second {
			t.Fatalf("%s: %v", n, d)
		}
	}
}
