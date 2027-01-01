package checker

import (
	"net"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// metad answers EUNKNOWN (the store timed out on every transaction, its own retries exhausted): the checker's
// client must re-send the same id and record the op's real outcome, not a failure: a mkdir whose commit applied
// is a success, and the directory exists exactly once.
func TestCheckerResolvesUnknownOutcome(t *testing.T) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	kv := metad.NewMemKV()
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	c := Dial(ol.Addr().String(), "uv", "u", false, nil)
	t.Cleanup(c.Close)
	if r, _ := c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: "x"}}, 10*time.Second); r == nil {
		t.Fatal("no answer before the fault")
	}
	r0 := UnknownRetries.Load()
	kv.ThenTimeoutNext.Store(100000)
	kv.CommitThenTimeout.Store(1)
	go func() {
		for i := 0; i < 600 && UnknownRetries.Load() == r0; i++ {
			time.Sleep(50 * time.Millisecond)
		}
		kv.TimeoutNext.Store(0)
	}()
	r, _ := c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: "d", Mode: 0o755}}, 30*time.Second)
	if r == nil || r.Errno != 0 || r.Inode == nil {
		t.Fatalf("committed mkdir recorded as %+v", r)
	}
	if UnknownRetries.Load() == r0 {
		t.Fatal("the outcome-unknown path was not exercised")
	}
	l, _ := c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: "d"}}, 10*time.Second)
	if l == nil || l.Errno != 0 || l.Inode.Ino != r.Inode.Ino {
		t.Fatalf("lookup after: %+v", l)
	}
}
