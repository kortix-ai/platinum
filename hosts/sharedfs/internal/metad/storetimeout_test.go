package metad

import (
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A store that does not answer in time (FDB 1031 after a recovery) must surface from fork and land as the
// outcome-unknown wire status (EUNKNOWN; EBUSY from the land's lease step), never as ENOENT/EIO, and re-running
// must complete the operation with the right result. The failure is injected at every update of the operation in turn.

func memOf(t *testing.T, e *tenv) *memKV {
	m, ok := e.kv.(*memKV)
	if !ok {
		t.Skip("needs the in-memory store (timeout injection)")
	}
	return m
}

func rerunnable(errno int) bool { return errno == wire2.EUNKNOWN || errno == wire2.EBUSY }

func TestForkStoreTimeoutIsRerunnable(t *testing.T) {
	for k := 0; k < 4; k++ {
		e := newEnv(t, nil)
		m := memOf(t, e)
		p := e.dial("fp", "P", false, "")
		f := p.ok(create(root, "f")).Inode.Ino
		pub(p, f, "base")
		child := fmt.Sprintf("fk%d", k)
		m.TimeoutAfter.Store(int32(k))
		r := p.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: child}})
		hit := m.TimeoutAfter.Load() < 0 // the injected failure fired inside the fork
		m.TimeoutAfter.Store(-1)
		if hit {
			if r.Errno != wire2.EUNKNOWN {
				t.Fatalf("k=%d: fork under a store timeout: errno %d (%s), want EUNKNOWN", k, r.Errno, r.Detail)
			}
			r = p.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: child}})
			if r.Errno != 0 && r.Errno != wire2.EEXIST {
				t.Fatalf("k=%d: re-run fork: %d %s", k, r.Errno, r.Detail)
			}
		} else if r.Errno != 0 {
			t.Fatalf("k=%d: fork: %d %s", k, r.Errno, r.Detail)
		}
		kc := e.dial(child, "K", false, "")
		if string(kc.look(root, "f").Inline) != "base" {
			t.Fatalf("k=%d: forked content", k)
		}
	}
}

func TestLandStoreTimeoutIsRerunnable(t *testing.T) {
	sawTimeout := false
	for k := 0; k < 40; k++ {
		e := newEnv(t, nil)
		m := memOf(t, e)
		p := e.dial("lp", "P", false, "")
		a := p.ok(create(root, "a")).Inode.Ino
		pub(p, a, "a0")
		p.fork("lk", "")
		kid := e.dial("lk", "K", false, "")
		pub(kid, a, "a-from-kid")
		kid.ok(create(root, "k1"))
		kd := kid.ok(mkdir(root, "kdir")).Inode.Ino
		kid.ok(create(kd, "deep"))
		kid.nc.Close()

		m.TimeoutAfter.Store(int32(k))
		r := p.landOp("lk", wire2.LandApply, "")
		hit := m.TimeoutAfter.Load() < 0
		m.TimeoutAfter.Store(-1)
		if !hit {
			if r.Errno != 0 {
				t.Fatalf("k=%d: land without a fault: %d %s", k, r.Errno, r.Detail)
			}
			if !sawTimeout {
				t.Fatal("no injected timeout ever fired inside land")
			}
			return // k is past the land's last update: every point was covered
		}
		if r.Errno == wire2.ENOENT || r.Errno == wire2.EIO || (r.Errno != 0 && !rerunnable(r.Errno)) {
			t.Fatalf("k=%d: land under a store timeout: errno %d (%s), want EUNKNOWN/EBUSY", k, r.Errno, r.Detail)
		}
		if r.Errno == wire2.EUNKNOWN {
			sawTimeout = true
		}
		for try := 0; r.Errno != 0 && try < 5; try++ {
			r = p.landOp("lk", wire2.LandApply, "") // re-run to complete
		}
		if r.Errno != 0 {
			t.Fatalf("k=%d: re-run land: %d %s", k, r.Errno, r.Detail)
		}
		if string(p.look(root, "a").Inline) != "a-from-kid" || p.look(root, "k1") == nil || p.look(kd, "deep") == nil {
			t.Fatalf("k=%d: land result after re-run", k)
		}
	}
	t.Fatal("land never completed without hitting the injected timeout (raise k)")
}

func TestLandMissingChildIsENOENT(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("lp", "P", false, "")
	if r := p.landOp("no-such-child", wire2.LandApply, ""); r.Errno != wire2.ENOENT {
		t.Fatalf("land of a missing child: %d %s, want ENOENT", r.Errno, r.Detail)
	}
}
