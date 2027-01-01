package client2

import (
	"net"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The store times out on every transaction (metad's own retries are exhausted), so metad answers EUNKNOWN; the
// client must re-send the same request id and get the op's real outcome once the store answers again: a
// committed op is a success (never a false failure), one that did not commit is executed by the re-send.

type knob interface {
	Store(int32)
	Load() int32
}

// store faults of the in-memory store (metad.memKV): see its TimeoutNext / CommitThenTimeout / ThenTimeoutNext
type storeKnobs struct{ next, commitThenTimeout, thenTimeoutNext knob }

func unknownEnv(t *testing.T, reqTimeout time.Duration) (*Client, storeKnobs) {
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
	c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "uv", Cache: t.TempDir(), ID: "u",
		Mountpoint: "/x", ReqTimeout: reqTimeout})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(); s.Close() })
	c.allocIno() // fill the inode range before the store turns sick
	return c, storeKnobs{&kv.TimeoutNext, &kv.CommitThenTimeout, &kv.ThenTimeoutNext}
}

// heal clears the store's sickness once the client has re-sent under the same id at least once
func heal(t *testing.T, c *Client, next knob) {
	t.Helper()
	go func() {
		for i := 0; i < 600 && c.stats.unknownRetries.Load() == 0; i++ {
			time.Sleep(50 * time.Millisecond)
		}
		next.Store(0)
	}()
}

func mkdirOnce(t *testing.T, c *Client, name string) (*wire2.Resp, syscall.Errno, uint64) {
	ino, _ := c.allocIno()
	r, errno := c.call(wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: name, Mode: 0o755, NewIno: ino})
	return r, errno, ino
}

func TestUnknownOutcomeThatCommittedIsASuccess(t *testing.T) {
	c, k := unknownEnv(t, 30*time.Second)
	k.thenTimeoutNext.Store(100000) // after the commit, every transaction times out ...
	k.commitThenTimeout.Store(1)    // ... the mkdir's commit applies but reports a timeout
	heal(t, c, k.next)
	r, errno, ino := mkdirOnce(t, c, "d1")
	if errno != 0 || r.Inode == nil || r.Inode.Ino != ino {
		t.Fatalf("a committed mkdir answered %v %+v: a false failure", errno, r)
	}
	if c.stats.unknownRetries.Load() == 0 {
		t.Fatal("the outcome-unknown path was not exercised (metad resolved it by itself)")
	}
	if l, e := c.call(wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: "d1"}); e != 0 || l.Inode.Ino != ino {
		t.Fatalf("lookup after: %v", e)
	}
}

func TestUnknownOutcomeThatDidNotCommitIsExecuted(t *testing.T) {
	c, k := unknownEnv(t, 30*time.Second)
	k.next.Store(100000) // every transaction times out, nothing commits
	heal(t, c, k.next)
	r, errno, ino := mkdirOnce(t, c, "d2")
	if errno != 0 || r.Inode == nil || r.Inode.Ino != ino {
		t.Fatalf("mkdir after the store came back: %v %+v", errno, r)
	}
	if c.stats.unknownRetries.Load() == 0 {
		t.Fatal("the outcome-unknown path was not exercised")
	}
}

func TestUnknownOutcomeUnresolvedIsNotEIO(t *testing.T) {
	c, k := unknownEnv(t, 12*time.Second)
	k.next.Store(1 << 30) // the store never answers within the deadline
	_, errno, _ := mkdirOnce(t, c, "d3")
	if errno != syscall.ETIMEDOUT {
		t.Fatalf("an unresolved unknown outcome surfaced as %v, want ETIMEDOUT (outcome unknown), never EIO", errno)
	}
	k.next.Store(0)
}
